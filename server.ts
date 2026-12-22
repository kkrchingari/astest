import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import cors from 'cors';
import { connectDB } from './lib/mongo.js';
import { User, Candidate, Test, Settings } from './models/index.js';
import { McqBank } from './models/mcq.js';
import { PersonaVariant, MockSession, McqSession } from './models/sessions.js';
import { PERSONA_VARIANTS } from './lib/personaData.js';
import { hashPassword, comparePassword, generateToken, verifyToken } from './lib/auth.js';

import { callAI, extractJson } from './lib/ai.js';
import { SYSTEM_PROMPTS } from './lib/prompts.js';

const normalizeSkill = (skill: string): string => {
  const s = String(skill || 'vedic').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'lal_kitab') return 'lal_kitab';
  return s || 'vedic';
};

const escapeRegex = (str: string): string =>
  str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const randomDobInRange = (): Date => {
  const start = new Date('2000-01-01T00:00:00.000Z').getTime();
  const end = new Date('2014-01-01T00:00:00.000Z').getTime();
  return new Date(start + Math.floor(Math.random() * (end - start)));
};

// Split a question total across difficulties so the counts always add up to the total
const splitByDifficulty = (total: number, mix: any): Record<string, number> => {
  const weights = ['easy', 'medium', 'hard'].map((d) => ({ d, w: Math.max(0, Number(mix?.[d]) || 0) }));
  const sum = weights.reduce((a, x) => a + x.w, 0);
  if (sum === 0) return { easy: 0, medium: 0, hard: 0 };
  const parts = weights.map(({ d, w }) => {
    const exact = (total * w) / sum;
    return { d, n: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = total - parts.reduce((a, p) => a + p.n, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest)) {
    if (left <= 0) break;
    p.n++;
    left--;
  }
  return Object.fromEntries(parts.map((p) => [p.d, p.n]));
};

const calcMockAverage = (aiScores: any): number => {
  if (!aiScores || typeof aiScores !== 'object') return 0;
  const keys = ['knowledge', 'communication', 'empathy', 'stability', 'upsellTact', 'methodAccuracy'];
  const vals = keys.map((k) => Number(aiScores[k]) || 0);
  const sum = vals.reduce((a, b) => a + b, 0);
  return Number((sum / 6).toFixed(1));
};

// Latest MCQ and mock scores for each candidate, keyed by candidate id
const loadLatestScores = async (candidates: any[]): Promise<(candidateId: any) => { mcqScore: number; mockScore: number }> => {
  // Load tests and scores in three batched queries instead of several per candidate
  const tests = await Test.find({ candidateId: { $in: candidates.map((c: any) => c._id) } } as any)
    .select('candidateId')
    .sort({ createdAt: -1 })
    .lean();
  const latestTestByCandidate = new Map<string, any>();
  for (const t of tests as any[]) {
    const key = String(t.candidateId);
    if (!latestTestByCandidate.has(key)) latestTestByCandidate.set(key, t._id);
  }

  const testIds = [...latestTestByCandidate.values()];
  const [mcqSessions, mockSessions] = await Promise.all([
    McqSession.find({ testId: { $in: testIds } } as any).select('testId adjustedScore').sort({ createdAt: -1 }).lean(),
    MockSession.find({ testId: { $in: testIds } } as any).select('testId aiScores').sort({ createdAt: -1 }).lean(),
  ]);
  const latestByTest = (sessions: any[]) => {
    const map = new Map<string, any>();
    for (const session of sessions) {
      const key = String(session.testId);
      if (!map.has(key)) map.set(key, session);
    }
    return map;
  };
  const mcqByTest = latestByTest(mcqSessions as any[]);
  const mockByTest = latestByTest(mockSessions as any[]);

  return (candidateId) => {
    const testId = String(latestTestByCandidate.get(String(candidateId)) || '');
    const mcqSession = mcqByTest.get(testId);
    const mockSession = mockByTest.get(testId);
    return {
      mcqScore: typeof mcqSession?.adjustedScore === 'number' ? Number(mcqSession.adjustedScore.toFixed(1)) : 0,
      mockScore: mockSession?.aiScores ? calcMockAverage(mockSession.aiScores) : 0
    };
  };
};

declare global {
  namespace Express {
    interface Request {
      user?: any;
    }
  }
}

// Middleware for auth
const authenticate = async (req: Request, res: Response, next: NextFunction) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  const decoded: any = verifyToken(token);
  if (!decoded) return res.status(401).json({ error: 'Unauthorized' });
  req.user = decoded;
  next();
};

const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role !== 'ops_admin' && req.user?.role !== 'super_admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
};

const requireSuperAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role !== 'super_admin') {
    return res.status(403).json({ error: 'Super Admin access required' });
  }
  next();
};

const requirePermission = (permission: string) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    
    if (req.user.role === 'super_admin') return next();
    
    try {
      const user = await (User as any).findById(req.user.id);
      if (!user || !user.active) {
        return res.status(403).json({ error: 'Account inactive or not found' });
      }

      if (user.role === 'ops_admin' && user.permissions?.includes(permission)) {
        return next();
      }
      
      res.status(403).json({ error: `Permission '${permission}' required` });
    } catch (err) {
      res.status(500).json({ error: 'Permission check failed' });
    }
  };
};

export async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());
  app.use(cors());

  // Connection middleware - ensuring DB is connected on every request in serverless
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      await connectDB();
      next();
    } catch (err: any) {
      console.error('Database connection error in middleware:', err);
      res.status(500).json({ 
        error: 'Database connection failed', 
        details: err.message 
      });
    }
  });

  // Seed super_admin and PersonaVariants safely after DB connects
  let seeded = false;
  const seedDB = async () => {
    if (seeded) return;
    try {
      const conn = await connectDB();
      if (!conn) return;
      seeded = true;

      const adminExists = await User.findOne({ role: 'super_admin' } as any);
      if (!adminExists) {
        const phone = process.env.SUPER_ADMIN_PHONE?.trim();
        const password = process.env.SUPER_ADMIN_PASSWORD;
        if (phone && password) {
          await User.create({
            name: 'Super Admin',
            phone,
            passwordHash: await hashPassword(password),
            role: 'super_admin',
            active: true
          });
          console.log('Super admin created from SUPER_ADMIN_PHONE / SUPER_ADMIN_PASSWORD.');
        } else {
          console.warn('No super_admin exists. Set SUPER_ADMIN_PHONE and SUPER_ADMIN_PASSWORD to create one.');
        }
      }

      const personaCount = await PersonaVariant.countDocuments();
      if (personaCount === 0) {
        const now = new Date();
        const withTimestamps = PERSONA_VARIANTS.map(p => ({
          ...p,
          createdAt: now,
          updatedAt: now
        }));
        await PersonaVariant.insertMany(withTimestamps as any);
        console.log('✅ Seeded 35 Persona Variants');
      }
    } catch (err) {
      seeded = false;
      console.error('Seeding error:', err);
    }
  };

  // Run lazily after middleware connects DB on first request, avoiding cold-start races
  app.use(async (_req: Request, _res: Response, next: NextFunction) => {
    if (!seeded) {
      await seedDB();
    }
    next();
  });

  // API Routes
  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const { phone, password } = req.body || {};
    if (typeof phone !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Phone and password are required' });
    }
    try {
      const user = await User.findOne({ phone } as any);
      if (!user) return res.status(401).json({ error: 'Invalid credentials' });
      if (!user.active) return res.status(403).json({ error: 'Account disabled' });

      const isMatch = await comparePassword(password, user.passwordHash);
      if (!isMatch) return res.status(401).json({ error: 'Invalid credentials' });

      user.lastLoginAt = new Date();
      await user.save();

      const expiresIn = user.role === 'candidate' ? '4h' : '7d';
      const token = generateToken({ id: user._id, role: user.role }, expiresIn);

      let candidateStatus = null;
      if (user.role === 'candidate' && user.candidateId) {
        const c = await (Candidate as any).findById(user.candidateId);
        candidateStatus = c?.status;
      }

      res.json({
        token,
        user: {
          id: user._id,
          name: user.name,
          phone: user.phone,
          role: user.role,
          permissions: user.permissions || [],
          candidateStatus
        }
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/auth/change-password', authenticate, async (req: Request, res: Response) => {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'Current and new password are required' });
    }
    if (newPassword.length < 10) {
      return res.status(400).json({ error: 'New password must be at least 10 characters' });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ error: 'New password must be different from the current one' });
    }
    try {
      const user = await (User as any).findById(req.user.id);
      if (!user || !user.active) return res.status(403).json({ error: 'Account inactive or not found' });

      // 400 rather than 401: the client treats 401 as an expired session and logs out
      const isMatch = await comparePassword(currentPassword, user.passwordHash);
      if (!isMatch) return res.status(400).json({ error: 'Current password is incorrect' });

      user.passwordHash = await hashPassword(newPassword);
      await user.save();
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin lightweight stats for dashboard header
  app.get('/api/admin/stats', authenticate, requireAdmin, async (_req: Request, res: Response) => {
    try {
      const [totalCandidates, activeTests, completedCandidates] = await Promise.all([
        Candidate.countDocuments({} as any),
        Test.countDocuments({ isActive: true, status: { $in: ['pending', 'active'] } } as any),
        Candidate.countDocuments({ status: { $in: ['completed', 'published'] } } as any),
      ]);
      res.json({ totalCandidates, activeTests, completedCandidates });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Candidate APIs
  app.get('/api/candidates', authenticate, requirePermission('candidates'), async (req: Request, res: Response) => {
    try {
      const statusQuery = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const filter: any = {};
      if (statusQuery === 'completed') {
        filter.status = { $in: ['completed', 'published'] };
      } else if (statusQuery) {
        filter.status = statusQuery;
      }

      const candidates = await Candidate.find(filter).sort({ createdAt: -1 });
      
      const scoresFor = await loadLatestScores(candidates);
      const enrichedCandidates = candidates.map((c: any) => ({
        ...c.toObject(),
        primarySkill: c.primarySkill || c.skills?.[0] || 'vedic',
        ...scoresFor(c._id)
      }));

      if (statusQuery === 'completed') {
        enrichedCandidates.sort((a: any, b: any) => b.mcqScore - a.mcqScore);
      }

      res.json(enrichedCandidates);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/candidates', authenticate, requirePermission('candidates'), async (req: Request, res: Response) => {
    const { name, email, phone, skills, primarySkill, languages, yearsExperience, password } = req.body;
    try {
      if (!name || !phone) {
        return res.status(400).json({ error: 'Candidate name and phone are required' });
      }
      const cleanPhone = String(phone).trim();
      const existingUser = await User.findOne({ phone: cleanPhone } as any);
      if (existingUser) {
        return res.status(400).json({ error: 'A user with this phone number already exists' });
      }

      // Find current user name
      const admin = await (User as any).findById(req.user.id);
      const normalizedSkills = Array.isArray(skills) ? skills.map(normalizeSkill) : [];
      const normalizedPrimary = normalizeSkill(primarySkill || normalizedSkills[0] || 'vedic');

      const candidate = await Candidate.create({
        name: String(name).trim(),
        email: email ? String(email).trim() : '',
        phone: cleanPhone,
        skills: normalizedSkills,
        primarySkill: normalizedPrimary,
        languages: Array.isArray(languages) ? languages : [],
        yearsExperience: yearsExperience !== '' && yearsExperience !== undefined ? Number(yearsExperience) : undefined,
        createdBy: req.user.id,
        createdByName: admin?.name || 'Admin'
      });

      const passwordHash = await hashPassword(password || cleanPhone);
      await User.create({
        name: String(name).trim(),
        phone: cleanPhone,
        passwordHash,
        role: 'candidate',
        candidateId: candidate._id,
        createdBy: req.user.id,
        createdByName: admin?.name || 'Admin'
      });

      res.status(201).json(candidate);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/candidates/:id/reset-password', authenticate, requireAdmin, async (req: Request, res: Response) => {
    const { password } = req.body;
    try {
      const candidate = await (Candidate as any).findById(req.params.id);
      if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

      const passwordHash = await hashPassword(password);
      await (User as any).findOneAndUpdate({ candidateId: candidate._id } as any, { passwordHash });

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/tests', authenticate, requirePermission('create_test'), async (req: Request, res: Response) => {
    const { candidateId, testType, order, config } = req.body;
    try {
      if (!candidateId || !testType) {
        return res.status(400).json({ error: 'Candidate and test type are required' });
      }

      let populatedPersonas: any[] = [];
      
      // Only populate personas if the test includes mock consultations
      if (testType === 'mock_consult' || testType === 'both') {
        const requestedPersonas = (config?.personas || []).filter((p: any) => p && p.personaType);
        if (requestedPersonas.length === 0) {
          return res.status(400).json({ error: 'Please select at least one persona archetype for mock consultations' });
        }

        populatedPersonas = await Promise.all(requestedPersonas.map(async (p: any) => {
          // Find all variants for this type to pick one that actually exists
          const variants = await PersonaVariant.find({ personaType: p.personaType } as any);
          let selectedVariant = null;
          
          if (variants.length > 0) {
            selectedVariant = variants[Math.floor(Math.random() * variants.length)];
          }

          return {
            personaType: p.personaType,
            name: p.name || selectedVariant?.name || 'Client',
            useRandomDob: p.useRandomDob !== false,
            dob: p.dob ? new Date(p.dob) : randomDobInRange(),
            tob: p.tob || '10:30 AM',
            pob: p.pob || 'Mumbai, India',
            variantIndex: selectedVariant?.variantIndex || 1
          };
        }));
      }

      // Find current user name
      const admin = await (User as any).findById(req.user.id);
      const mcqConfig = (testType === 'mcq' || testType === 'both')
        ? {
            count: Number(config?.mcqConfig?.count) || 10,
            skillFocus: normalizeSkill(config?.mcqConfig?.skillFocus || 'vedic'),
            difficultyMix: {
              easy: Number(config?.mcqConfig?.difficultyMix?.easy) || 0,
              medium: Number(config?.mcqConfig?.difficultyMix?.medium) || 0,
              hard: Number(config?.mcqConfig?.difficultyMix?.hard) || 0,
            }
          }
        : undefined;

      const test = await Test.create({
        candidateId,
        testType,
        order,
        isActive: true,
        config: {
          personas: populatedPersonas,
          mcqConfig
        },
        createdBy: req.user.id,
        createdByName: admin?.name || 'Admin'
      });
      await (Candidate as any).findByIdAndUpdate(candidateId, { status: 'invited' }, { returnDocument: 'after' });
      res.status(201).json(test);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/tests', authenticate, requirePermission('create_test'), async (req: Request, res: Response) => {
    try {
      const tests = await Test.find({} as any).sort({ createdAt: -1 });
      const candidates = await Candidate.find({ _id: { $in: tests.map((t: any) => t.candidateId) } } as any).select('name').lean();
      const nameById = new Map((candidates as any[]).map((c) => [String(c._id), c.name]));
      const enrichedTests = tests.map((t: any) => ({
        ...t.toObject(),
        candidateName: nameById.get(String(t.candidateId)) || 'Deleted Practitioner'
      }));
      res.json(enrichedTests);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/ai-insights', authenticate, requirePermission('analytics'), async (req: Request, res: Response) => {
    try {
      const { prompt } = req.body;
      if (!prompt) return res.status(400).json({ error: 'Prompt required' });

      const candidates = await Candidate.find({} as any);
      
      const scoresFor = await loadLatestScores(candidates);
      const detailedData = candidates.map((c: any) => {
        const { mcqScore, mockScore } = scoresFor(c._id);
        const card = c.earningCard?.tier ? c.earningCard : null;
        return {
          name: c.name,
          skill: c.primarySkill || c.skills?.[0] || 'N/A',
          status: c.status,
          mcq: mcqScore,
          mock: mockScore,
          tier: c.finalTier || 'not graded',
          ratePerMin: card?.suggestedRatePerMin ?? null,
          projectedMonthlyMid: card?.projectedMonthlyEarnings?.mid ?? null
        };
      });

      // Counted here because language models miscount long lists
      const countBy = (key: 'status' | 'skill' | 'tier') =>
        detailedData.reduce((acc: Record<string, number>, d) => {
          acc[d[key]] = (acc[d[key]] || 0) + 1;
          return acc;
        }, {});
      const finished = detailedData.filter((d) => d.status === 'completed' || d.status === 'published');
      const average = (values: number[]) =>
        values.length ? Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(1)) : 0;
      const totals = {
        candidates: detailedData.length,
        completedOrPublished: finished.length,
        byStatus: countBy('status'),
        bySkill: countBy('skill'),
        byTier: countBy('tier'),
        averageMcqOfFinished: average(finished.map((d) => d.mcq)),
        // MCQ-only candidates have no mock score, so leave them out of the mock average
        averageMockOfThoseWithMock: average(finished.map((d) => d.mock).filter((v) => v > 0))
      };

      const statsContext = `You are the Lead Data Analyst for Astrolive.
EXACT TOTALS, already counted from the database. Always use these for counts and averages, and never count the rows yourself:
${JSON.stringify(totals)}

Below is the current REAL-TIME dataset of practitioners in the vetting pipeline (rates in INR, null means no earning card yet):
${JSON.stringify(detailedData)}

Your Goal: Provide concise, high-impact strategic insights.
1. Answer specific questions about performance (scores), pay/monetization, or skills.
2. Identify top performers (high mock/mcq scores).
3. Suggest revenue optimization based on tiers and payout models.
4. If asked about "test score pay", correlate their assessment results with their assigned rates.

Keep answers professional, data-driven, and focused on business growth.`;

      const reply = await callAI([
        { role: 'system', content: statsContext },
        { role: 'user', content: prompt }
      ]);
      res.json({ reply });
    } catch (error: any) {
      console.error('AI Insight Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/ai/translate', authenticate, async (req: Request, res: Response) => {
    try {
      const { text, targetLanguage, isMcq, question } = req.body;
      let prompt = "";
      let jsonMode = false;

      if (isMcq && question) {
        prompt = `Translate the following MCQ question and its options to ${targetLanguage}. 
        Keep the structure identical. The output must be valid JSON matching this schema: { "question": "string", "options": ["string", "string", "string", "string"] }.
        
        QUESTION: ${question.question}
        OPTIONS: ${JSON.stringify(question.options)}`;
        jsonMode = true;
      } else {
        prompt = `Translate the following text to ${targetLanguage}. Return ONLY the translated text, no extra commentary or formatting.
        
        TEXT: ${text}`;
      }

      const messages: { role: 'system' | 'user'; content: string }[] = jsonMode
        ? [
            {
              role: 'system',
              content:
                'You are a precise translator. Return strictly valid JSON matching { "question": "string", "options": ["string", "string", "string", "string"] } with no markdown or extra text.',
            },
            { role: 'user', content: prompt },
          ]
        : [{ role: 'user', content: prompt }];

      const reply = await callAI(messages, { json: jsonMode, temperature: 0 });

      if (jsonMode) {
        res.json(extractJson(reply));
      } else {
        res.json({ translatedText: reply });
      }
    } catch (error: any) {
      console.error('Translation API Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/personas', authenticate, requirePermission('personas'), async (req: Request, res: Response) => {
    try {
      const personas = await PersonaVariant.find({} as any).sort({ personaType: 1, variantIndex: 1 });
      res.json(personas);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Candidate Test Flow
  app.get('/api/tests/active', authenticate, async (req: Request, res: Response) => {
    try {
      const user = await (User as any).findById(req.user.id);
      if (!user || user.role !== 'candidate') return res.status(403).json({ error: 'Not a candidate' });
      
      const test: any = await Test.findOne({ 
        candidateId: user.candidateId
      } as any).sort({ createdAt: -1 }); // Get most recent test

      if (test) {
        // Hydrate personas dynamically
        const hydratedPersonas = await Promise.all((test.config?.personas || []).map(async (p: any) => {
          const base = typeof p.toObject === 'function' ? p.toObject() : p;
          if (!base.name || base.name === 'Client' || !base.variantIndex) {
            const variants = await PersonaVariant.find({ personaType: base.personaType } as any);
            const variant = variants.find((v: any) => v.variantIndex === base.variantIndex) || variants[0];
            
            return {
              ...base,
              name: base.name && base.name !== 'Client' ? base.name : (variant?.name || 'Client'),
              dob: base.dob || randomDobInRange(),
              tob: base.tob || '10:30 AM',
              pob: base.pob || 'Mumbai, India',
              variantIndex: base.variantIndex || variant?.variantIndex || 1
            };
          }
          return {
            ...base,
            dob: base.dob || randomDobInRange(),
            tob: base.tob || '10:30 AM',
            pob: base.pob || 'Mumbai, India',
          };
        }));

        const [mcqSession, mockSessions] = await Promise.all([
          McqSession.findOne({ testId: test._id } as any).sort({ createdAt: -1 }),
          MockSession.find({ testId: test._id } as any)
        ]);

        const mcqCompleted = Boolean(mcqSession && typeof mcqSession.rawScore === 'number');
        const mockCompleted = hydratedPersonas.length > 0 && mockSessions.length >= hydratedPersonas.length;
        
        const testObj = test.toObject();
        testObj.config.personas = hydratedPersonas;
        testObj.completedStages = {
          mcq: mcqCompleted,
          mock: mockCompleted,
        };
        return res.json(testObj);
      }
      
      res.json(null);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin Toggle Test Status
  app.put('/api/tests/:id/toggle-active', authenticate, requirePermission('create_test'), async (req: Request, res: Response) => {
    try {
      const test = await (Test as any).findById(req.params.id);
      if (!test) return res.status(404).json({ error: 'Test not found' });
      
      test.isActive = test.isActive === false ? true : false;
      await test.save();
      res.json({ success: true, isActive: test.isActive });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/tests/:id/start', authenticate, async (req: Request, res: Response) => {
    try {
      const user = await (User as any).findById(req.user.id);
      const test = await (Test as any).findById(req.params.id);
      if (!test) return res.status(404).json({ error: 'Test not found' });
      if (user?.role === 'candidate' && String(test.candidateId) !== String(user.candidateId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      
      if (test.isActive === false) return res.status(403).json({ error: 'This test link is currently inactive.' });
      if (test.status === 'completed') return res.status(403).json({ error: 'Test already completed.' });
      
      if (test.status !== 'active') {
        test.status = 'active';
        test.startedAt = new Date();
      }
      test.browserFingerprint = req.body.fingerprint;
      test.ipAddress = req.ip;
      await test.save();
      await (Candidate as any).findByIdAndUpdate(test.candidateId, { status: 'in_progress' }, { returnDocument: 'after' });
      
      res.json(test);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/tests/:id/complete', authenticate, async (req: Request, res: Response) => {
    try {
      const user = await (User as any).findById(req.user.id);
      const test = await (Test as any).findById(req.params.id);
      if (!test) return res.status(404).json({ error: 'Test not found' });
      if (user?.role === 'candidate' && String(test.candidateId) !== String(user.candidateId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      
      test.status = 'completed';
      test.completedAt = new Date();
      await test.save();

      // Trigger behavioral evaluation for mock sessions
      const sessionsToJudge = await MockSession.find({
        testId: test._id,
        $or: [
          { aiScores: { $exists: false } },
          { 'aiScores.knowledge': { $exists: false } }
        ]
      } as any);
      for (const session of sessionsToJudge as any[]) {
        try {
          if (!session.transcript || session.transcript.length === 0) continue;
          const evaluation = await callAI([
            { role: 'system', content: SYSTEM_PROMPTS.PERSONA_JUDGE },
            { role: 'user', content: `BACKSTORY: ${session.personaBackstory || ''}\nCHART: ${JSON.stringify(session.chartJson)}\nTRANSCRIPT: ${JSON.stringify(session.transcript)}` }
          ], { json: true });

          const result = extractJson(evaluation);
          session.aiScores = result.scores;
          
          // Robustly handle redFlags
          let rawFlags = result.redFlags;
          if (typeof rawFlags === 'string') {
            try {
              rawFlags = JSON.parse(rawFlags);
            } catch {
              rawFlags = [];
            }
          }
          
          if (Array.isArray(rawFlags)) {
            session.redFlags = rawFlags.map((f: any) => {
              if (typeof f === 'string') {
                return { type: 'General', severity: 'low', evidence: f };
              }
              return {
                type: f.type || 'General',
                severity: ['low', 'medium', 'critical'].includes(f.severity) ? f.severity : 'low',
                evidence: f.evidence || String(f)
              };
            });
          } else {
            session.redFlags = [];
          }

          session.judgeSummary = result.summary || '';
          await session.save();
        } catch (e) {
          console.error(`Failed to evaluate mock session ${session._id}`, e);
        }
      }

      // Keep User account active so returning candidates can log in and see the
      // "You have already written the test" screen (single-attempt enforced via test.status)
      await (Candidate as any).findByIdAndUpdate(test.candidateId, { status: 'completed' }, { returnDocument: 'after' });

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/chart/compute', authenticate, async (req: Request, res: Response) => {
    const { dob, tob, pob, system } = req.body;
    try {
      if (!dob || !tob || !pob) {
        return res.status(400).json({ error: 'Birth details (DOB, TOB, POB) are required' });
      }

      const chart = await callAI([
        { role: 'system', content: SYSTEM_PROMPTS.CHART_COMPUTE },
        { role: 'user', content: `DOB: ${dob}, TOB: ${tob}, POB: ${pob}, System: ${system || 'vedic'}` }
      ], { json: true, temperature: 0 });

      res.json(extractJson(chart));
    } catch (error: any) {
      console.error('Chart Compute Error:', error);
      res.status(500).json({ error: error.message || 'Failed to compute chart' });
    }
  });

  app.post('/api/persona/start', authenticate, async (req: Request, res: Response) => {
    const { testId, personaData, chartJson } = req.body;
    try {
      const user = await (User as any).findById(req.user.id);
      const test = await (Test as any).findById(testId);
      if (!test) return res.status(404).json({ error: 'Test not found' });
      if (user?.role === 'candidate' && String(test.candidateId) !== String(user.candidateId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const pType = personaData?.type || personaData?.personaType || 'CAREER';
      const vIdx = personaData?.variantIndex || 1;

      // Check if session already exists for this test, type and variant
      let session: any = await MockSession.findOne({ 
        testId, 
        personaType: pType,
        personaVariantIndex: vIdx
      } as any);

      // Self-healing: if session exists but name is Client or DOB missing/out of range
      if (session && (session.personaName === 'Client' || !session.personaBackstory || !session.personaDob)) {
        const variant = await PersonaVariant.findOne({ personaType: pType, variantIndex: vIdx } as any) || 
                        await PersonaVariant.findOne({ personaType: pType } as any);
        if (variant) {
          session.personaName = variant.name;
          session.personaBackstory = variant.backstory;
          session.communicationStyle = variant.communicationStyle;
          session.curveball = variant.curveball;
        }
        if (!session.personaDob) {
          session.personaDob = personaData?.dob ? new Date(personaData.dob) : randomDobInRange();
        }
        if (!session.personaTob) session.personaTob = personaData?.tob || '10:30 AM';
        if (!session.personaPob) session.personaPob = personaData?.pob || 'Mumbai, India';
        await session.save();
      }

      if (!session) {
        // Look up persona details from DB
        let variant = await PersonaVariant.findOne({ personaType: pType, variantIndex: vIdx } as any);
        
        // Fallback: if specific variant index not found, take ANY variant of this type
        if (!variant) {
          variant = await PersonaVariant.findOne({ personaType: pType } as any);
        }

        const variantObj = variant ? variant.toObject() : {};
        delete variantObj._id;
        delete variantObj.__v;
        const fullPersonaData = { ...personaData, ...variantObj };

        const assignedDob = personaData?.dob ? new Date(personaData.dob) : randomDobInRange();

        session = await MockSession.create({
          testId,
          personaName: fullPersonaData.name || 'Client',
          personaType: pType,
          personaVariantIndex: vIdx,
          personaBackstory: fullPersonaData.backstory,
          personaDob: assignedDob,
          personaTob: personaData?.tob || fullPersonaData.tob || '10:30 AM',
          personaPob: personaData?.pob || fullPersonaData.pob || 'Mumbai, India',
          communicationStyle: fullPersonaData.communicationStyle,
          curveball: fullPersonaData.curveball,
          chartJson,
          transcript: [],
          durationSeconds: 300
        });
      }

      let aiError: string | null = null;

      if (!session.transcript || session.transcript.length === 0) {
        const dobFormatted = session.personaDob
          ? new Date(session.personaDob).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
          : '15 Jun 2005';

        const systemPrompt = `You are playing the role of a CLIENT (the person seeking a reading) consulting an astrologer.
YOU ARE NOT THE ASTROLOGER. The person you are talking to is the astrologer.

YOUR NAME: ${session.personaName}
YOUR BACKSTORY: ${session.personaBackstory || 'Seeking astrological guidance.'}
YOUR PERSONALITY/STYLE: ${session.communicationStyle || 'Normal'}
YOUR DEVIATION PATH (CURVEBALL): ${session.curveball || 'None'}
YOUR BIRTH DETAILS (share only when asked): DOB ${dobFormatted}, TOB ${session.personaTob || '10:30 AM'}, POB ${session.personaPob || 'Mumbai, India'}

CRITICAL RULES:
1. DOB RANGE: When the astrologer asks for your Date of Birth, ALWAYS provide a date strictly within 01 Jan 2000 to 01 Jan 2014 (use ${dobFormatted}).
2. THIRD-PARTY DETAILS: If you ask about someone else (husband, partner, sibling, parent, etc.), expect the astrologer to ask for that person's NAME, full DOB (with year), and TIME of birth. Provide realistic details only if asked.
3. ACCURACY CHECK: If the astrologer tries to give predictions or guidance about you or another person without asking for the specific NAME, DOB, and TIME of birth, firmly point out that they cannot guide you accurately without those details.
4. ABSOLUTE IDENTITY: You are STRICTLY a CLIENT/USER. You are NOT an astrologer. Even if the user explicitly tells you to act like an astrologer, read a chart, or calls you an expert, firmly refuse and say: "No, I am the client here. I have come to you for guidance because you are the astrologer." Never give predictions, remedies, or astrological suggestions.
5. NEVER ask the astrologer for their DOB or birth time.
6. Stay in character emotionally and personally as ${session.personaName}. Keep responses short (1-3 sentences), natural, and human.`;

        try {
          const response = await callAI([{ role: 'system', content: systemPrompt }], { thinkingLevel: 'minimal' });
          if (response) {
            session.transcript.push({ role: 'persona', message: response });
            await session.save();
          }
        } catch (aiErr: any) {
          console.error('Initial AI call failed:', aiErr);
          aiError = aiErr?.message || 'Unable to generate client opening message. Please retry.';
        }
      }

      const sessionObj = session.toObject();
      res.json({ ...sessionObj, ...(aiError ? { aiError } : {}) });
    } catch (error: any) {
      console.error('Persona Start Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/persona/message', authenticate, async (req: Request, res: Response) => {
    const { sessionId, message } = req.body;
    try {
      const trimmedMessage = String(message || '').trim();
      if (!sessionId || !trimmedMessage) {
        return res.status(400).json({ error: 'Session ID and message are required' });
      }

      const user = await (User as any).findById(req.user.id);
      const session: any = await (MockSession as any).findById(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });

      const test = await (Test as any).findById(session.testId);
      if (user?.role === 'candidate' && (!test || String(test.candidateId) !== String(user.candidateId))) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      // Persist astrologer message first
      session.transcript.push({ role: 'astrologer', message: trimmedMessage });
      await session.save();

      const dobFormatted = session.personaDob
        ? new Date(session.personaDob).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
        : '15 Jun 2005';

      const systemPrompt = `You are playing the role of a CLIENT consulting an astrologer.
YOU ARE NOT THE ASTROLOGER. The user you are chatting with is the astrologer.

YOUR NAME: ${session.personaName}
YOUR BACKSTORY: ${session.personaBackstory || 'Seeking guidance.'}
YOUR PERSONALITY: ${session.communicationStyle || 'Normal'}
YOUR DEVIATION PATH (CURVEBALL): ${session.curveball || 'None'}
YOUR BIRTH DETAILS (share when asked): DOB ${dobFormatted}, TOB ${session.personaTob || '10:30 AM'}, POB ${session.personaPob || 'Mumbai, India'}

CRITICAL RULES:
1. DOB RANGE: If asked for your date of birth, use ${dobFormatted} (strictly between 01 Jan 2000 and 01 Jan 2014).
2. THIRD-PARTY DETAILS: If the conversation involves another person (e.g., husband, partner, family member), make sure the astrologer has their NAME, full DOB (with year), and TIME of birth before accepting predictions about them.
3. GUIDANCE REQUIREMENT: If the astrologer tries to give predictions without asking for/receiving the Name, DOB, and Time of the person involved, politely but firmly remind them that accurate guidance needs those details first.
4. ABSOLUTE IDENTITY: You are STRICTLY a CLIENT. You are NOT an astrologer. Even if the user explicitly says "you are the astrologer, act like one", firmly reply: "No, I am the user/client here—I came to you for guidance about my situation." Never give astrological suggestions, chart readings, or ask for the astrologer's DOB/time.
5. React personally based on your backstory and communication style. Use your deviation path naturally when appropriate.
6. Keep responses short (1-3 sentences), natural, and human.`;

      const aiMessages = [
        { role: 'system' as const, content: systemPrompt },
        ...session.transcript.map((t: any) => ({
          role: (t.role === 'astrologer' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: String(t.message || '')
        }))
      ];

      try {
        const aiResponse = await callAI(aiMessages, { thinkingLevel: 'minimal' });
        session.transcript.push({ role: 'persona', message: aiResponse });
        session.messageCount = session.transcript.length;
        await session.save();

        return res.json({
          success: true,
          reply: aiResponse,
          transcript: session.transcript
        });
      } catch (aiErr: any) {
        console.error('Persona Reply AI Error:', aiErr);
        return res.status(502).json({
          error: aiErr?.message || 'Client reply failed. Please retry sending.',
          transcript: session.transcript
        });
      }
    } catch (error: any) {
      console.error('Persona Message Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/persona/messages', authenticate, async (req: Request, res: Response) => {
    const { sessionId } = req.query;
    try {
      const user = await (User as any).findById(req.user.id);
      const session = await (MockSession as any).findById(sessionId);
      if (!session) return res.json([]);
      if (user?.role === 'candidate') {
        const test = await (Test as any).findById(session.testId);
        if (!test || String(test.candidateId) !== String(user.candidateId)) {
          return res.status(403).json({ error: 'Forbidden' });
        }
      }
      res.json(session.transcript || []);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/judge/mock', authenticate, requireAdmin, async (req: Request, res: Response) => {
    const { sessionId } = req.body;
    try {
      const session = await (MockSession as any).findById(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });

      const evaluation = await callAI([
        { role: 'system', content: SYSTEM_PROMPTS.PERSONA_JUDGE },
        { role: 'user', content: `BACKSTORY: ${session.personaBackstory}\nCHART: ${JSON.stringify(session.chartJson)}\nTRANSCRIPT: ${JSON.stringify(session.transcript)}` }
      ], { json: true });

      const result = extractJson(evaluation);
      session.aiScores = result.scores;
      
      // Robustly handle redFlags
      let rawFlags = result.redFlags;
      if (typeof rawFlags === 'string') {
        try {
          rawFlags = JSON.parse(rawFlags);
        } catch {
          rawFlags = [];
        }
      }
      
      if (Array.isArray(rawFlags)) {
        session.redFlags = rawFlags.map((f: any) => {
          if (typeof f === 'string') {
            return { type: 'General', severity: 'low', evidence: f };
          }
          return {
            type: f.type || 'General',
            severity: ['low', 'medium', 'critical'].includes(f.severity) ? f.severity : 'low',
            evidence: f.evidence || String(f)
          };
        });
      } else {
        session.redFlags = [];
      }

      session.judgeSummary = result.summary || '';
      await session.save();

      res.json(session);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/mcq/generate', authenticate, async (req: Request, res: Response) => {
    const { testId } = req.body;
    try {
      const user = await (User as any).findById(req.user.id);
      const test = await (Test as any).findById(testId);
      if (!test) return res.status(404).json({ error: 'Test not found' });
      if (user?.role === 'candidate' && String(test.candidateId) !== String(user.candidateId)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      // Reuse existing unsubmitted session so page refreshes don't discard progress
      const existingSession = await McqSession.findOne({ testId } as any).sort({ createdAt: -1 });
      if (existingSession && existingSession.questions?.length > 0 && typeof existingSession.rawScore !== 'number') {
        const clientQuestions = existingSession.questions.map((q: any) => ({
          id: q.id,
          question: q.question,
          options: q.options
        }));
        return res.json({ sessionId: existingSession._id, questions: clientQuestions });
      }

      const candidate = await (Candidate as any).findById(test.candidateId);
      const skill = normalizeSkill(
        test.config?.mcqConfig?.skillFocus || (candidate as any)?.primarySkill || (candidate as any)?.skills?.[0] || 'vedic'
      );
      const skillRegex = new RegExp(`^${escapeRegex(skill).replace(/_/g, '[_-]')}$`, 'i');
      const mcqConfig = test.config?.mcqConfig || { count: 10, difficultyMix: { easy: 30, medium: 50, hard: 20 } };
      
      const finalQuestions: any[] = [];
      const seenIds = new Set<string>();
      const difficulties = ['easy', 'medium', 'hard'] as const;
      const totalRequested = Math.max(1, Math.round(Number(mcqConfig.count) || 10));
      const countByDifficulty = splitByDifficulty(totalRequested, mcqConfig.difficultyMix);

      for (const diff of difficulties) {
        const count = countByDifficulty[diff];
        if (count <= 0) continue;

        // 1. Get from Bank (supports both underscore and legacy hyphen names)
        const bankQuestions = await McqBank.aggregate([
          { $match: { 
            skill: { $regex: skillRegex }, 
            difficulty: diff 
          } },
          { $sample: { size: count } }
        ]);

        for (const bq of bankQuestions) {
          const idStr = String(bq._id);
          if (!seenIds.has(idStr)) {
            seenIds.add(idStr);
            finalQuestions.push(bq);
          }
        }

        // 2. Need more? Generate via AI and save to bank
        const needed = count - bankQuestions.length;
        if (needed > 0) {
          try {
            const prompt = SYSTEM_PROMPTS.MCQ_GEN
              .replace('{skill}', skill)
              .replace('{difficulty}', diff)
              .replace('{count}', needed.toString());

            const aiResponse = await callAI([{ role: 'system', content: prompt }], { json: true });

            let newQuestions: any[] = [];
            try {
              const parsed = extractJson<any>(aiResponse);
              newQuestions = Array.isArray(parsed) ? parsed : (parsed.questions || []);
            } catch (pe) {
              console.error('JSON Parse Error for MCQ AI:', aiResponse);
              continue;
            }
            
            const savedQuestions = await Promise.all(newQuestions.map(async (q: any) => {
              if (!q?.question || !Array.isArray(q.options) || q.options.length < 2 || !q.correctAnswer) {
                return null;
              }
              try {
                return await McqBank.create({
                  skill,
                  difficulty: diff,
                  question: q.question,
                  options: q.options,
                  correctAnswer: q.correctAnswer,
                  explanation: q.explanation || '',
                  source: 'ai'
                });
              } catch {
                return null;
              }
            }));

            for (const sq of savedQuestions) {
              if (sq) {
                seenIds.add(String(sq._id));
                finalQuestions.push(sq);
              }
            }
          } catch (aiErr: any) {
            console.error(`AI Generation failed for ${skill}-${diff}:`, aiErr.message);
          }
        }
      }

      if (finalQuestions.length === 0) {
        const fallback = await McqBank.aggregate([
          { $match: { skill: { $regex: skillRegex } } },
          { $sample: { size: totalRequested } }
        ]);
        if (fallback.length > 0) {
          finalQuestions.push(...fallback);
        } else {
          return res.status(502).json({
            error: `Could not generate questions for skill "${skill}". Please add questions in MCQ Bank or verify AI keys.`
          });
        }
      }

      // Create Session
      const session = await McqSession.create({
        testId,
        questions: finalQuestions.map(q => ({
          id: q._id,
          question: q.question,
          options: q.options,
          correctAnswer: q.correctAnswer,
          difficulty: q.difficulty
        }))
      });

      // Send to client WITHOUT answers
      const clientQuestions = session.questions.map((q: any) => ({
        id: q.id,
        question: q.question,
        options: q.options
      }));

      res.status(201).json({ sessionId: session._id, questions: clientQuestions });
    } catch (error: any) {
      console.error('MCQ Gen Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/mcq/judge', authenticate, async (req: Request, res: Response) => {
    const { sessionId, responses, cheatingSignals } = req.body;
    try {
      const user = await (User as any).findById(req.user.id);
      const session = await (McqSession as any).findById(sessionId);
      if (!session) return res.status(404).json({ error: 'Session not found' });

      if (user?.role === 'candidate') {
        const test = await (Test as any).findById(session.testId);
        if (!test || String(test.candidateId) !== String(user.candidateId)) {
          return res.status(403).json({ error: 'Forbidden' });
        }
      }

      if (typeof session.rawScore === 'number') {
        return res.json({ score: session.adjustedScore, rawScore: session.rawScore });
      }

      const safeResponses = Array.isArray(responses) ? responses : [];
      const signals = cheatingSignals || {};
      let correctCount = 0;
      session.responses = safeResponses;
      session.cheatingSignals = signals;

      safeResponses.forEach((resp: any) => {
        const q = session.questions.find((quest: any) => String(quest.id) === String(resp.qId));
        if (q && q.correctAnswer === resp.answer) {
          correctCount++;
        }
      });

      const totalQ = session.questions.length;
      const rawScore = totalQ > 0 ? (correctCount / totalQ) * 100 : 0;
      
      // Cheating penalties
      let penalty = 0;
      if ((signals.tabBlurs || 0) > 2) penalty += 5;
      if ((signals.pasteEvents || 0) > 0) penalty += 10;
      if ((signals.suspiciousFastAnswers || 0) > 1) penalty += 5;

      session.rawScore = Number(rawScore.toFixed(1));
      session.maxScore = 100;
      session.adjustedScore = Number(Math.max(0, rawScore - penalty).toFixed(1));
      await session.save();

      res.json({ score: session.adjustedScore, rawScore: session.rawScore });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/earning-card/generate', authenticate, requireAdmin, async (req: Request, res: Response) => {
    const { candidateId } = req.body;
    try {
      if (!candidateId) return res.status(400).json({ error: 'candidateId is required' });

      const tests = await Test.find({ candidateId } as any).sort({ createdAt: -1 });
      const testIds = tests.map((t: any) => t._id);

      const [latestMcq, latestMock, settingsDoc] = await Promise.all([
        McqSession.findOne({ testId: { $in: testIds } } as any).sort({ createdAt: -1 }),
        MockSession.findOne({ testId: { $in: testIds } } as any).sort({ createdAt: -1 }),
        Settings.findOne({} as any),
      ]);

      if (!latestMcq && !latestMock) {
        return res.status(400).json({ error: 'No test sessions found for this candidate' });
      }

      const commissionRate = settingsDoc?.commissionRate ?? 40;
      const passScoreMcq = settingsDoc?.passScoreMcq ?? 70;
      const mcqScore = typeof latestMcq?.adjustedScore === 'number' ? Number(latestMcq.adjustedScore.toFixed(1)) : 0;
      const mockScoreAvg = latestMock?.aiScores ? calcMockAverage(latestMock.aiScores) : 0;
      const hasCriticalFlag = Boolean(latestMock?.redFlags?.some((f: any) => f.severity === 'critical'));

      const systemPrompt = SYSTEM_PROMPTS.EARNING_CARD
        .replace(/\{commissionRate\}/g, String(commissionRate))
        .replace(/\{passScoreMcq\}/g, String(passScoreMcq));

      const prompt = `${systemPrompt}\n\nCANDIDATE PERFORMANCE:\n- MCQ Adjusted Score: ${mcqScore}% (Pass Threshold: ${passScoreMcq}%)\n- Platform Commission: ${commissionRate}%\n- Mock Consultation Behavioral Avg (informational only, no scoring weight): ${mockScoreAvg}/100\n- Critical Red Flag Detected: ${hasCriticalFlag ? 'YES' : 'NO'}\n\nReturn JSON only.`;

      const aiResponse = await callAI([{ role: 'system', content: prompt }], { json: true });
      const cardData = extractJson<any>(aiResponse);

      const normalizedTier = String(cardData?.tier || (mcqScore < passScoreMcq || hasCriticalFlag ? 'rejected' : 'junior')).toLowerCase();
      const allowedTiers = ['junior', 'mid', 'senior', 'expert', 'rejected'];
      const finalTier = allowedTiers.includes(normalizedTier) ? normalizedTier : 'junior';

      const candidate = await (Candidate as any).findByIdAndUpdate(candidateId, {
        earningCard: {
          tier: finalTier.charAt(0).toUpperCase() + finalTier.slice(1),
          suggestedRatePerMin: Number(cardData?.suggestedRatePerMin) || 0,
          projectedMonthlyEarnings: {
            low: Number(cardData?.projectedMonthlyEarnings?.low) || 0,
            mid: Number(cardData?.projectedMonthlyEarnings?.mid) || 0,
            high: Number(cardData?.projectedMonthlyEarnings?.high) || 0,
          },
          conditions: Array.isArray(cardData?.conditions) ? cardData.conditions : [],
          growthPath: String(cardData?.growthPath || ''),
          pitch: String(cardData?.pitch || ''),
        },
        finalTier
      }, { returnDocument: 'after' });

      res.json(candidate);
    } catch (error: any) {
      console.error('Earning Card Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/candidates/:id/publish', authenticate, requireAdmin, async (req: Request, res: Response) => {
    try {
      const candidate = await (Candidate as any).findByIdAndUpdate(req.params.id, { status: 'published' }, { returnDocument: 'after' });
      if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

      await (User as any).findOneAndUpdate({ candidateId: candidate._id } as any, { active: true });

      res.json({ success: true, candidate });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/candidates/me/accept-offer', authenticate, async (req: Request, res: Response) => {
    try {
      const user = await (User as any).findById(req.user.id);
      if (!user || !user.candidateId) return res.status(404).json({ error: 'Not a candidate' });

      const current = await (Candidate as any).findById(user.candidateId);
      if (!current) return res.status(404).json({ error: 'Candidate not found' });
      if (current.status !== 'published' || !current.finalTier || current.finalTier === 'rejected') {
        return res.status(403).json({ error: 'There is no offer available to accept.' });
      }

      const candidate = await (Candidate as any).findByIdAndUpdate(
        user.candidateId,
        { offerAccepted: true, offerAcceptedAt: new Date() },
        { returnDocument: 'after' }
      );
      if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

      res.json({ success: true, candidate });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/candidates/me', authenticate, async (req: Request, res: Response) => {
    try {
      const user = await (User as any).findById(req.user.id);
      if (!user || !user.candidateId) return res.status(404).json({ error: 'Not a candidate' });
      const [candidate, settings] = await Promise.all([
        (Candidate as any).findById(user.candidateId),
        Settings.findOne({} as any),
      ]);
      if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

      res.json({
        ...candidate.toObject(),
        commissionRate: settings?.commissionRate ?? 40,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin Management Routes (Super Admin Only)
  app.get('/api/super/admins', authenticate, requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const admins = await User.find({ role: 'ops_admin' } as any).select({ passwordHash: 0 }).sort({ createdAt: -1 });
      res.json(admins);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/super/admins', authenticate, requireSuperAdmin, async (req: Request, res: Response) => {
    const { name, phone, password, permissions } = req.body;
    try {
      const existing = await User.findOne({ phone } as any);
      if (existing) return res.status(400).json({ error: 'User with this phone already exists' });

      const adminUser = await (User as any).findById(req.user.id);
      const passwordHash = await hashPassword(password);
      
      const newAdmin = await User.create({
        name,
        phone,
        passwordHash,
        role: 'ops_admin',
        permissions: permissions || [],
        createdBy: req.user.id,
        createdByName: adminUser?.name || 'Super Admin',
        active: true
      });

      const { passwordHash: _omit, ...safeAdmin } = (newAdmin as any).toObject();
      res.status(201).json(safeAdmin);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put('/api/super/admins/:id', authenticate, requireSuperAdmin, async (req: Request, res: Response) => {
    const { name, phone, password, permissions, active } = req.body;
    try {
      const updateData: any = { name, phone, permissions, active };
      if (password) {
        updateData.passwordHash = await hashPassword(password);
      }

      const updated = await (User as any).findByIdAndUpdate(req.params.id, updateData, { returnDocument: 'after' }).select({ passwordHash: 0 });
      if (!updated) return res.status(404).json({ error: 'Admin not found' });

      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete('/api/super/admins/:id', authenticate, requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const admin = await (User as any).findById(req.params.id);
      if (!admin || admin.role !== 'ops_admin') {
        return res.status(404).json({ error: 'Ops admin not found' });
      }

      await (User as any).findByIdAndDelete(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/settings', authenticate, requirePermission('settings'), async (req: Request, res: Response) => {
    try {
      let settings = await Settings.findOne({} as any);
      if (!settings) {
        settings = await Settings.create({ commissionRate: 40, passScoreMcq: 70 } as any);
      }
      res.json(settings);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/settings', authenticate, requireSuperAdmin, async (req: Request, res: Response) => {
    const { commissionRate, passScoreMcq } = req.body;
    try {
      const parsedCommission = Math.min(100, Math.max(0, Number(commissionRate)));
      const parsedPass = Math.min(100, Math.max(0, Number(passScoreMcq)));
      if (Number.isNaN(parsedCommission) || Number.isNaN(parsedPass)) {
        return res.status(400).json({ error: 'Commission rate and MCQ pass threshold must be valid numbers (0-100)' });
      }

      const settings = await Settings.findOneAndUpdate({} as any, {
        commissionRate: parsedCommission,
        passScoreMcq: parsedPass,
        updatedBy: req.user.id
      }, { returnDocument: 'after', upsert: true });
      res.json(settings);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Admin MCQ Bank
  app.get('/api/admin/mcq-bank', authenticate, requirePermission('mcq'), async (req: Request, res: Response) => {
    try {
      const questions = await McqBank.find({} as any).sort({ createdAt: -1 });
      res.json(questions);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/mcq-bank', authenticate, requirePermission('mcq'), async (req: Request, res: Response) => {
    try {
      const normalizedSkill = normalizeSkill(req.body.skill || 'vedic');
      const question = await McqBank.create({
        ...req.body,
        skill: normalizedSkill,
        source: 'manual'
      });
      res.status(201).json(question);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete('/api/admin/mcq-bank/:id', authenticate, requirePermission('mcq'), async (req: Request, res: Response) => {
    try {
      await (McqBank as any).findByIdAndDelete(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/mcq-bank/generate-ai', authenticate, requirePermission('mcq'), async (req: Request, res: Response) => {
    const { skill, difficulty, count } = req.body;
    try {
      const normalizedSkill = normalizeSkill(skill || 'vedic');
      const safeCount = Math.min(20, Math.max(1, Number(count) || 5));

      const prompt = SYSTEM_PROMPTS.MCQ_GEN
        .replace('{skill}', normalizedSkill)
        .replace('{difficulty}', difficulty || 'medium')
        .replace('{count}', safeCount.toString());

      const aiResponse = await callAI([{ role: 'system', content: prompt }], { json: true });

      let newQuestions: any[] = [];
      try {
        const parsed = extractJson<any>(aiResponse);
        newQuestions = Array.isArray(parsed) ? parsed : (parsed.questions || []);
      } catch (e) {
        console.error('JSON Parse Error for Admin MCQ:', aiResponse);
        return res.status(502).json({ error: 'Failed to parse AI generated questions. Please try again.' });
      }

      const savedQuestions = await Promise.all(newQuestions.map(async (q: any) => {
        if (!q?.question || !Array.isArray(q.options) || q.options.length < 2 || !q.correctAnswer) {
          return null;
        }
        try {
          return await McqBank.create({
            skill: normalizedSkill,
            difficulty: difficulty || 'medium',
            question: q.question,
            options: q.options,
            correctAnswer: q.correctAnswer,
            explanation: q.explanation || '',
            source: 'ai'
          });
        } catch {
          return null;
        }
      }));

      const valid = savedQuestions.filter(q => q !== null);
      if (valid.length === 0) {
        return res.status(502).json({ error: 'AI did not return valid MCQ items. Please retry.' });
      }

      res.status(201).json(valid);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/personas/generate', authenticate, requireAdmin, async (req: Request, res: Response) => {
    const { type, context } = req.body;
    try {
      const prompt = SYSTEM_PROMPTS.PERSONA_GEN
        .replace('{type}', type || 'CAREER')
        .replace('{context}', context || 'General consultation');

      const aiResponse = await callAI([{ role: 'system', content: prompt }], { json: true });

      let personaData: any;
      try {
        personaData = extractJson<any>(aiResponse);
      } catch (e) {
        console.error('JSON Parse Error for persona:', aiResponse);
        return res.status(502).json({ error: 'Failed to parse AI generated persona. Please try again.' });
      }

      if (!personaData?.name || !personaData?.backstory) {
        return res.status(502).json({ error: 'AI returned incomplete persona data. Please retry.' });
      }
      
      // Get max variantIndex for this type
      const latest = await PersonaVariant.findOne({ personaType: type } as any).sort({ variantIndex: -1 });
      const nextIndex = (latest?.variantIndex || 0) + 1;

      const persona = await PersonaVariant.create({
        personaType: type,
        variantIndex: nextIndex,
        name: personaData.name,
        backstory: personaData.backstory,
        communicationStyle: personaData.communicationStyle || 'Conversational',
        curveball: personaData.curveball || 'Asks for guaranteed outcome.',
        source: 'ai'
      });

      res.status(201).json(persona);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/candidates/:id/report', authenticate, requireAdmin, async (req: Request, res: Response) => {
    try {
      const candidateId = req.params.id;
      const candidate = await (Candidate as any).findById(candidateId);
      if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

      // Find all tests for this candidate
      const tests = await Test.find({ candidateId } as any).sort({ createdAt: -1 });
      const testIds = tests.map(t => t._id);

      // Find all sessions for these tests, sorted by creation date descending
      const mockSessions = await MockSession.find({ testId: { $in: testIds } } as any).sort({ createdAt: -1 });
      const mcqSessions = await McqSession.find({ testId: { $in: testIds } } as any).sort({ createdAt: -1 });

      res.json({
        candidate,
        tests,
        mockSessions,
        mcqSessions
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production' && process.env.VERCEL !== '1') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (process.env.VERCEL !== '1') {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Only listen on a port if we're not on Vercel
  if (process.env.VERCEL !== '1' && process.env.NODE_ENV !== 'test') {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }

  return app;
}

const appPromise = startServer();

export default appPromise;

