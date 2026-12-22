import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { 
  Stars, Send, Clock, AlertCircle, Loader2, 
  ChevronLeft, ChevronRight, Bookmark, CheckCircle2,
  Globe, Menu, X, HelpCircle, LayoutGrid
} from 'lucide-react';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  SheetClose,
} from "@/components/ui/sheet";
import api from '@/src/lib/api';
import { cn } from '@/lib/utils';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import { translateMcqQuestion } from '@/src/lib/translation';

import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const LANGUAGES = [
  { label: 'English', value: 'english' },
  { label: 'Hindi (हिंदी)', value: 'hindi' },
  { label: 'Telugu (తెలుగు)', value: 'telugu' },
  { label: 'Tamil (தமிழ்)', value: 'tamil' },
  { label: 'Other', value: 'other' }
];

const UI_STRINGS: Record<string, Record<string, string>> = {
  hindi: {
    question_palette: 'प्रश्न पैलेट',
    legend: 'संकेत',
    answered: 'उत्तर दिया',
    marked_review: 'समीक्षा के लिए चिह्नित',
    not_visited: 'देखा नहीं गया',
    submit_test: 'टेस्ट जमा करें',
    previous: 'पिछला',
    mark_for_review: 'समीक्षा के लिए चिह्नित करें',
    save_next: 'सहेजें और अगला',
    question: 'प्रश्न',
    loading_questions: 'खगोलीय प्रश्न सिंक हो रहे हैं...',
    consultation: 'परामर्श'
  },
  telugu: {
    question_palette: 'ప్రశ్నల పట్టిక',
    legend: 'సూచిక',
    answered: 'సమాధానం ఇచ్చారు',
    marked_review: 'సమీక్ష కోసం మార్క్ చేసారు',
    not_visited: 'చూడలేదు',
    submit_test: 'టెస్ట్ సమర్పించు',
    previous: 'మునుపటి',
    mark_for_review: 'సమీక్ష కోసం మార్క్ చేయండి',
    save_next: 'సేవ్ చేసి తదుపరి',
    question: 'ప్రశ్న',
    loading_questions: 'ప్రశ్నలు లోడ్ అవుతున్నాయి...',
    consultation: 'సంప్రదింపులు'
  },
  tamil: {
    question_palette: 'வினா மெனு',
    legend: 'விளக்கம்',
    answered: 'பதிலளிக்கப்பட்டது',
    marked_review: 'மதிப்பாய்விற்கு குறிக்கப்பட்டது',
    not_visited: 'பார்க்கப்படவில்லை',
    submit_test: 'சமர்ப்பிக்கவும்',
    previous: 'முந்தைய',
    mark_for_review: 'மதிப்பாய்விற்கு குறிக்கவும்',
    save_next: 'சேமித்து அடுத்து',
    question: 'கேள்வி',
    loading_questions: 'கேள்விகள் ஏற்றப்படுகின்றன...',
    consultation: 'ஆலோசனை'
  }
};

export default function TestInterface({ user }: { user: any }) {
  const [test, setTest] = useState<any>(null);
  const [currentStage, setCurrentStage] = useState<'mock' | 'mcq' | 'complete' | 'loading'>('loading');
  
  // MCQ State
  const [mcqSessionId, setMcqSessionId] = useState<string | null>(null);
  const [mcqQuestions, setMcqQuestions] = useState<any[]>([]);
  const [mcqIndex, setMcqIndex] = useState(0);
  const [mcqResponses, setMcqResponses] = useState<Record<string, string>>({});
  const [markedForReview, setMarkedForReview] = useState<Set<number>>(new Set());
  const [mcqLoading, setMcqLoading] = useState(false);
  const [mcqTimer, setMcqTimer] = useState(3600); 
  const [currentLanguage, setCurrentLanguage] = useState('english');
  const [translatedQuestion, setTranslatedQuestion] = useState<any>(null);
  const [translating, setTranslating] = useState(false);

  const t = (key: string) => {
    return UI_STRINGS[currentLanguage]?.[key] || {
      question_palette: 'Question Palette',
      legend: 'Legend',
      answered: 'Answered',
      marked_review: 'Marked for Review',
      not_visited: 'Not Visited',
      submit_test: 'Submit Test',
      previous: 'Previous',
      mark_for_review: 'Mark for Review',
      save_next: 'Save & Next',
      question: 'Question',
      loading_questions: 'Syncing Celestial Questions...',
      consultation: 'Consultation'
    }[key] || key;
  };

  const [cheatingSignals, setCheatingSignals] = useState({
    tabBlurs: 0,
    pasteEvents: 0,
    suspiciousFastAnswers: 0
  });

  const [personaIndex, setPersonaIndex] = useState(0);
  const [personaSession, setPersonaSession] = useState<any>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [input, setInput] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [timeLeft, setTimeLeft] = useState(300); 
  const [chart, setChart] = useState<any>(null);
  const [chartLoading, setChartLoading] = useState(false);
  const [sessionActive, setSessionActive] = useState(false);
  const [testError, setTestError] = useState('');
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [candidate, setCandidate] = useState<any>(null);
  const [mcqError, setMcqError] = useState('');
  const [mcqSubmitting, setMcqSubmitting] = useState(false);
  const [mockError, setMockError] = useState('');
  const [aiGreetingError, setAiGreetingError] = useState('');
  const [finishingTest, setFinishingTest] = useState(false);
  
  const [redirectCountdown, setRedirectCountdown] = useState(5);
  
  const scrollRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (test && !test.isActive && redirectCountdown > 0) {
      const timer = setInterval(() => {
        setRedirectCountdown(prev => {
          if (prev <= 1) {
            window.location.href = 'https://astrolive.app/chat';
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
      return () => clearInterval(timer);
    }
  }, [test, redirectCountdown]);

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [testRes, candidateRes] = await Promise.all([
          api.get('/tests/active'),
          api.get('/candidates/me').catch(() => ({ data: null }))
        ]);

        if (testRes.data) {
          const data = testRes.data;
          setTest(data);
          
          if (data.isActive && data.status !== 'completed') {
            const doneMcq = Boolean(data.completedStages?.mcq);
            const doneMock = Boolean(data.completedStages?.mock);

            if (data.testType === 'mcq') {
              setCurrentStage(doneMcq ? 'complete' : 'mcq');
            } else if (data.testType === 'mock_consult') {
              setCurrentStage(doneMock ? 'complete' : 'mock');
            } else if (data.testType === 'both') {
              if (doneMcq && doneMock) {
                await api.post(`/tests/${data._id}/complete`).catch(() => {});
                navigate('/test-complete');
                return;
              } else if (doneMcq) {
                setCurrentStage('mock');
              } else if (doneMock) {
                setCurrentStage('mcq');
              } else {
                setCurrentStage(data.order === 'mcq_first' ? 'mcq' : 'mock');
              }
            }
            await api.post(`/tests/${data._id}/start`, { fingerprint: navigator.userAgent }).catch(() => {});
          } else {
            setCurrentStage('complete'); 
          }
        } else {
          setTestError("No pending audition found.");
        }

        if (candidateRes.data) {
          setCandidate(candidateRes.data);
        }
      } catch (err: any) {
        setTestError(err?.response?.data?.error || "Error loading audition data.");
      }
    };
    fetchData();
  }, [navigate]);

  const loadMcqQuestions = async () => {
    if (!test?._id) return;
    setMcqLoading(true);
    setMcqError('');
    try {
      const { data } = await api.post('/mcq/generate', { testId: test._id });
      setMcqSessionId(data.sessionId);
      setMcqQuestions(data.questions || []);
      setMcqTimer(Math.max(1, (data.questions?.length || 1)) * 60);
    } catch (err: any) {
      setMcqError(err?.response?.data?.error || 'Failed to load MCQ questions. Please retry.');
    } finally {
      setMcqLoading(false);
    }
  };

  useEffect(() => {
    if (currentStage === 'mcq' && test?._id && mcqQuestions.length === 0 && !mcqError) {
       loadMcqQuestions();

       const handleBlur = () => setCheatingSignals(prev => ({ ...prev, tabBlurs: prev.tabBlurs + 1 }));
       const handlePaste = (e: any) => { e.preventDefault(); setCheatingSignals(prev => ({ ...prev, pasteEvents: prev.pasteEvents + 1 })); };
       window.addEventListener('blur', handleBlur);
       window.addEventListener('paste', handlePaste);
       return () => { window.removeEventListener('blur', handleBlur); window.removeEventListener('paste', handlePaste); };
    }
  }, [currentStage, test?._id, mcqQuestions.length]);

  useEffect(() => {
    if (currentStage === 'mcq' && mcqQuestions.length > 0 && mcqTimer > 0 && !mcqSubmitting) {
      const timer = setInterval(() => setMcqTimer(t => t - 1), 1000);
      return () => clearInterval(timer);
    } else if (mcqTimer === 0 && currentStage === 'mcq' && mcqQuestions.length > 0 && !mcqSubmitting) {
      handleSubmitTest();
    }
  }, [currentStage, mcqQuestions.length, mcqTimer, mcqSubmitting]);

  useEffect(() => {
    if (currentStage === 'mcq' && mcqQuestions[mcqIndex]) {
      if (currentLanguage === 'english') {
        setTranslatedQuestion(null);
        return;
      }

      const performTranslation = async () => {
        setTranslating(true);
        const translated = await translateMcqQuestion(mcqQuestions[mcqIndex], currentLanguage);
        setTranslatedQuestion(translated);
        setTranslating(false);
      };
      performTranslation();
    }
  }, [mcqIndex, currentLanguage, currentStage, mcqQuestions]);

  const currentQuestion = translatedQuestion || mcqQuestions[mcqIndex];

  const handleSelectOption = (option: string) => {
    setMcqResponses(prev => ({
      ...prev,
      [mcqQuestions[mcqIndex].id]: option
    }));
  };

  const toggleMarkForReview = () => {
    setMarkedForReview(prev => {
      const next = new Set(prev);
      if (next.has(mcqIndex)) next.delete(mcqIndex);
      else next.add(mcqIndex);
      return next;
    });
  };

  const handleNext = () => {
    if (mcqIndex < mcqQuestions.length - 1) {
      setMcqIndex(mcqIndex + 1);
    }
  };

  const handlePrev = () => {
    if (mcqIndex > 0) {
      setMcqIndex(mcqIndex - 1);
    }
  };

  const handleSubmitTest = async () => {
    if (mcqSubmitting || !mcqSessionId || mcqQuestions.length === 0) return;
    setMcqSubmitting(true);
    setMcqLoading(true);
    setMcqError('');
    try {
      const formattedResponses = mcqQuestions.map(q => ({
        qId: q.id,
        answer: mcqResponses[q.id] || '',
        timeTakenSec: 0 
      }));

      await api.post('/mcq/judge', {
        sessionId: mcqSessionId,
        responses: formattedResponses,
        cheatingSignals
      });
      
      if (test.testType === 'both' && test.order === 'mcq_first' && !test.completedStages?.mock) {
        setCurrentStage('mock');
      } else {
        await finishTest();
      }
    } catch (err: any) {
      setMcqError(err?.response?.data?.error || 'Failed to submit test. Please try again.');
    } finally {
      setMcqLoading(false);
      setMcqSubmitting(false);
    }
  };

  const finishTest = async () => {
    if (finishingTest || !test?._id) return;
    setFinishingTest(true);
    try {
      await api.post(`/tests/${test._id}/complete`);
      navigate('/test-complete');
    } catch (err: any) {
      const msg = err?.response?.data?.error || 'Failed to finalize your test submission. Please retry.';
      setMcqError(msg);
      setMockError(msg);
    } finally {
      setFinishingTest(false);
    }
  };

  // Mock stage timer logic
  useEffect(() => {
    if (currentStage === 'mock' && sessionActive && timeLeft > 0) {
      const timer = setInterval(() => setTimeLeft(t => t - 1), 1000);
      return () => clearInterval(timer);
    } else if (timeLeft === 0 && sessionActive) {
      handleEndSession();
    }
  }, [currentStage, sessionActive, timeLeft]);

  // Auto-scroll mock consultation chat to latest message
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isTyping]);

  const startSession = async () => {
    setChartLoading(true);
    setMockError('');
    setAiGreetingError('');
    const persona = test?.config?.personas?.[personaIndex];
    if (!persona) {
      setMockError('No client persona configured for this consultation stage.');
      setChartLoading(false);
      return;
    }
    try {
      const { data: chartData } = await api.post('/chart/compute', { 
        dob: persona.dob, 
        tob: persona.tob || '12:00', 
        pob: persona.pob || 'Mumbai',
        system: user.primarySkill 
      });
      setChart(chartData);

      const { data: sessionData } = await api.post('/persona/start', {
         testId: test._id,
         personaData: { ...persona, type: persona.personaType },
         chartJson: chartData
      });

      setPersonaSession(sessionData);
      setMessages(Array.isArray(sessionData.transcript) ? sessionData.transcript : []);
      if (sessionData.aiError) {
        setAiGreetingError(sessionData.aiError);
      }
      setSessionActive(true);
    } catch (err: any) {
      setMockError(err?.response?.data?.error || 'Could not start the consultation session. Please retry.');
    } finally {
      setChartLoading(false);
    }
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || isTyping || !personaSession?._id) return;
    setMockError('');
    setAiGreetingError('');
    const previousMessages = messages;
    setMessages([...messages, { role: 'astrologer', message: trimmed }]);
    setInput('');
    setIsTyping(true);
    try {
      const { data } = await api.post('/persona/message', {
        sessionId: personaSession._id,
        message: trimmed
      });
      if (Array.isArray(data.transcript)) {
        setMessages(data.transcript);
      } else if (data.reply) {
        setMessages(prev => [...prev, { role: 'persona', message: data.reply }]);
      }
    } catch (err: any) {
      const errData = err?.response?.data;
      if (Array.isArray(errData?.transcript)) {
        setMessages(errData.transcript);
      } else {
        setMessages(previousMessages);
        setInput(trimmed);
      }
      setMockError(errData?.error || 'The client could not reply right now. Please try sending again.');
    } finally {
      setIsTyping(false);
    }
  };

  const handleEndSession = async () => {
    setSessionActive(false);
    setMockError('');
    setAiGreetingError('');
    if (personaIndex < (test.config.personas.length - 1)) {
      setPersonaIndex(personaIndex + 1);
      setPersonaSession(null);
      setMessages([]);
      setChart(null);
      setTimeLeft(300);
    } else {
      if (test.testType === 'both' && test.order === 'mock_first' && !test.completedStages?.mcq) {
        setCurrentStage('mcq');
      } else {
        await finishTest();
      }
    }
  };

  const testName = useMemo(() => {
    if (!test) return "Assessment";
    const skillName = candidate?.skills?.[0] || user.primarySkill || "Astrology";
    return `${skillName.toUpperCase()} ENTRANCE EVALUATION`;
  }, [test, candidate, user.primarySkill]);

  if (testError) return <div className="h-screen bg-slate-50 flex items-center justify-center text-slate-900 font-bold p-4 text-center">{testError}</div>;

  if (test && !test.isActive) {
    return (
      <div className="h-screen bg-slate-50 flex flex-col items-center justify-center p-8 text-center space-y-6">
        <div className="w-20 h-20 bg-rose-50 rounded-full flex items-center justify-center text-rose-500 mb-2">
          <AlertCircle className="w-10 h-10" />
        </div>
        <div className="space-y-2">
          <h2 className="text-3xl font-serif font-black text-astro-navy tracking-tight">Assesment link inactive</h2>
          <p className="text-astro-navy/60 max-w-md mx-auto">
            This audition link has been deactivated. If you believe this is a discrepancy, please contact your recruiter.
          </p>
        </div>
        <div className="border-t border-astro-gold/20 pt-6 w-full max-w-xs">
          <p className="text-[10px] font-bold uppercase tracking-widest text-astro-navy/40 mb-2">Redirecting to Astrolive in</p>
          <div className="text-4xl font-serif font-black text-astro-gold">{redirectCountdown}</div>
        </div>
      </div>
    );
  }

  if (test && test.status === 'completed') {
    return (
      <div className="h-screen bg-slate-50 flex flex-col items-center justify-center p-8 text-center space-y-6">
        <div className="w-20 h-20 bg-emerald-50 rounded-full flex items-center justify-center text-emerald-500 mb-2">
          <CheckCircle2 className="w-10 h-10" />
        </div>
        <div className="space-y-4">
          <h2 className="text-3xl font-serif font-black text-astro-navy tracking-tight">You have already written the test</h2>
          <p className="text-astro-navy/60 max-w-md mx-auto">
            Your results are under review. Thank you for participating in the audition process.
          </p>
          <div className="pt-4">
            <Button 
               onClick={() => window.location.href = 'https://astrolive.app'}
               className="bg-astro-navy text-astro-gold font-bold px-8 h-12 rounded-xl"
            >
              Explore Astrolive
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!test || (currentStage === 'loading')) return <div className="h-screen bg-[#1a1a3e] flex items-center justify-center text-white italic">Manifesting Test Environment...</div>;

  const isTimeCritical = mcqTimer < 300; 

  if (currentStage === 'mcq') {
    const renderPalette = (isMobile = false) => (
      <div className={cn("flex flex-col h-full bg-white", isMobile ? "" : "w-[280px] border-r border-slate-200 shadow-sm")}>
        <div className="p-5 border-b border-slate-100">
          <h4 className="text-[11px] font-bold uppercase tracking-widest text-slate-400 mb-4">{t('question_palette')}</h4>
          <div className="grid grid-cols-5 gap-2.5">
            {mcqQuestions.map((_, i) => {
              const isSelected = mcqIndex === i;
              const isAnswered = !!mcqResponses[mcqQuestions[i].id];
              const isMarked = markedForReview.has(i);
              
              const button = (
                <button
                  key={i}
                  onClick={() => setMcqIndex(i)}
                  className={cn(
                    "w-10 h-10 rounded-md flex items-center justify-center text-xs font-bold transition-all border",
                    isSelected ? "ring-2 ring-indigo-500 ring-offset-2" : "",
                    isMarked 
                      ? "bg-purple-500 text-white border-purple-600" 
                      : isAnswered 
                        ? "bg-emerald-500 text-white border-emerald-600" 
                        : "bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100"
                  )}
                >
                  {i + 1}
                </button>
              );

              if (isMobile) {
                return (
                  <SheetClose key={i} render={button} />
                );
              }

              return button;
            })}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          <div>
            <h4 className="text-[11px] font-bold uppercase tracking-widest text-slate-400 mb-3">{t('legend')}</h4>
            <div className="space-y-2.5">
              <div className="flex items-center gap-3 text-xs font-medium text-slate-600">
                <div className="w-3.5 h-3.5 rounded bg-emerald-500" /> {t('answered')}
              </div>
              <div className="flex items-center gap-3 text-xs font-medium text-slate-600">
                <div className="w-3.5 h-3.5 rounded bg-purple-500" /> {t('marked_review')}
              </div>
              <div className="flex items-center gap-3 text-xs font-medium text-slate-600">
                <div className="w-3.5 h-3.5 rounded bg-slate-50 border border-slate-200" /> {t('not_visited')}
              </div>
            </div>
          </div>
        </div>

        <div className="p-5 border-t border-slate-100 bg-slate-50/50">
          <Button 
            className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold h-11 shadow-lg shadow-indigo-100 disabled:opacity-50"
            onClick={handleSubmitTest}
            disabled={mcqSubmitting || mcqLoading || mcqQuestions.length === 0}
          >
            {mcqSubmitting ? 'Submitting...' : t('submit_test')}
          </Button>
        </div>
      </div>
    );

    return (
      <div className="h-screen flex flex-col bg-[#F8F9FA] text-slate-900 overflow-hidden select-none">
        {/* TOP BAR */}
        <header className="h-14 md:h-16 bg-white border-b border-slate-200 flex items-center justify-between px-4 md:px-6 z-30 shadow-sm shrink-0 sticky top-0">
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-2 px-2 md:px-3 py-1.5 bg-indigo-50 text-indigo-700 rounded-lg border border-indigo-100">
              <Stars className="w-4 h-4 md:w-5 md:h-5" />
              <span className="font-bold text-[10px] md:text-sm tracking-tight truncate max-w-[140px] md:max-w-none">{testName}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 md:gap-6">
            <div className="flex items-center gap-1 md:gap-3">
              <Globe className="w-3 h-3 md:w-4 md:h-4 text-slate-400" />
              <Select value={currentLanguage} onValueChange={setCurrentLanguage}>
                <SelectTrigger className="w-[100px] md:w-[150px] h-8 md:h-9 text-[10px] md:text-xs font-semibold border-slate-200 bg-slate-50">
                  <SelectValue placeholder="Language" />
                </SelectTrigger>
                <SelectContent>
                  {LANGUAGES.map(lang => (
                    <SelectItem key={lang.value} value={lang.value}>{lang.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className={cn(
              "flex items-center gap-2 md:gap-3 px-3 md:px-4 py-1 md:py-1.5 rounded-full border transition-all duration-300",
              isTimeCritical ? "bg-red-50 text-red-600 border-red-200 animate-pulse" : "bg-slate-100 text-slate-700 border-slate-200"
            )}>
              <Clock className={cn("w-3 h-3 md:w-4 md:h-4", isTimeCritical ? "text-red-500" : "text-slate-500")} />
              <span className="font-mono font-bold text-[10px] md:text-sm">
                {Math.floor(mcqTimer / 3600).toString().padStart(2, '0')}:
                {Math.floor((mcqTimer % 3600) / 60).toString().padStart(2, '0')}:
                {(mcqTimer % 60).toString().padStart(2, '0')}
              </span>
            </div>
          </div>
        </header>

        <div className="flex flex-1 overflow-hidden relative">
          {/* DESKTOP SIDEBAR */}
          <aside className="hidden md:flex flex-col">
            {renderPalette()}
          </aside>

          {/* MOBILE DRAWER TRIGGER */}
          <Sheet>
            <SheetTrigger
              render={
                <Button 
                  variant="outline" 
                  className="md:hidden fixed right-4 bottom-24 z-40 bg-indigo-600 hover:bg-indigo-700 text-white shadow-2xl rounded-full w-14 h-14 p-0 flex items-center justify-center border-none"
                />
              }
            >
              <LayoutGrid className="w-7 h-7" />
            </SheetTrigger>
            <SheetContent side="right" className="w-[300px] p-0 border-l border-slate-200">
              <SheetHeader className="p-5 border-b border-slate-100 bg-slate-50 shadow-sm">
                <SheetTitle className="text-sm font-bold text-slate-500 uppercase tracking-widest">Navigation</SheetTitle>
              </SheetHeader>
              {renderPalette(true)}
            </SheetContent>
          </Sheet>

          {/* MAIN CONTENT */}
          <main className="flex-1 flex flex-col min-w-0 bg-[#F8F9FA] overflow-hidden">
            <div className="flex-1 overflow-y-auto p-4 md:p-10 scroll-smooth">
              {mcqError && (
                <div className="max-w-3xl mx-auto mb-6 p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-center justify-between gap-4 text-rose-700">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{mcqError}</span>
                  </div>
                  <Button variant="outline" size="sm" onClick={loadMcqQuestions} disabled={mcqLoading} className="border-rose-200 text-rose-700 hover:bg-rose-100 shrink-0">
                    Retry
                  </Button>
                </div>
              )}
              {mcqLoading ? (
                <div className="h-full flex flex-col items-center justify-center gap-4 text-indigo-600">
                  <Loader2 className="w-12 h-12 animate-spin" />
                  <p className="font-medium animate-pulse">{t('loading_questions')}</p>
                </div>
              ) : mcqQuestions.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center gap-4 text-slate-500">
                  <p className="text-sm font-medium">No questions available right now.</p>
                  <Button onClick={loadMcqQuestions} className="bg-indigo-600 text-white">Load Questions</Button>
                </div>
              ) : (
                <div className="max-w-3xl mx-auto w-full space-y-4 md:space-y-8 pb-24 md:pb-8">
                  <div className="flex justify-between items-center border-b border-slate-200 pb-3 md:pb-5">
                    <div>
                      <h2 className="text-lg md:text-xl font-bold text-slate-900">{t('question')} {mcqIndex + 1}</h2>
                      <span className="text-[10px] text-slate-500">MCQ Single Correct Option</span>
                    </div>
                    <Badge variant="outline" className="bg-white px-2 md:px-3 py-1 text-[9px] md:text-[10px] font-bold border-slate-200">
                      Phase II: Logic
                    </Badge>
                  </div>

                  <div className="space-y-4 md:space-y-6">
                    <div className="p-5 md:p-8 bg-white border border-slate-200 rounded-xl md:rounded-2xl shadow-sm min-h-[100px] md:min-h-[140px] flex items-center relative overflow-hidden">
                      {translating && <div className="absolute inset-0 bg-white/50 backdrop-blur-sm z-10 flex items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-indigo-600" /></div>}
                      <p className="text-[15px] md:text-2xl font-serif text-slate-800 italic leading-relaxed">
                        {currentQuestion?.question}
                      </p>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 md:gap-3">
                      {currentQuestion?.options.map((opt: string, i: number) => {
                        const isSelected = mcqResponses[mcqQuestions[mcqIndex].id] === mcqQuestions[mcqIndex].options[i];
                        return (
                          <button
                            key={i}
                            onClick={() => handleSelectOption(mcqQuestions[mcqIndex].options[i])}
                            className={cn(
                              "flex items-center gap-3 md:gap-4 p-4 md:p-5 rounded-xl border-2 text-left transition-all group min-h-[60px] md:min-h-0",
                              isSelected 
                                ? "bg-indigo-50 border-indigo-500 shadow-md shadow-indigo-100" 
                                : "bg-white border-slate-100 active:bg-slate-50 md:hover:border-indigo-200 md:hover:bg-slate-50"
                            )}
                          >
                            <div className={cn(
                              "w-8 h-8 md:w-9 md:h-9 rounded-full border-2 flex items-center justify-center text-[11px] md:text-xs font-bold transition-colors shrink-0",
                              isSelected ? "bg-indigo-500 border-indigo-500 text-white" : "border-slate-200 group-hover:border-indigo-300 text-slate-400 group-hover:text-indigo-600"
                            )}>
                              {String.fromCharCode(65 + i)}
                            </div>
                            <span className={cn("font-medium text-sm md:text-base", isSelected ? "text-indigo-900" : "text-slate-600")}>{opt}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* FOOTER */}
            <footer className="fixed bottom-0 left-0 right-0 md:static h-20 bg-white border-t border-slate-200 px-4 md:px-6 flex items-center justify-between z-30 shadow-[0_-4px_12px_rgba(0,0,0,0.03)] shrink-0">
               <div className="flex items-center gap-2 md:gap-3">
                 <Button variant="outline" className="h-10 md:h-11 px-3 md:px-4 text-[11px] md:text-sm font-bold border-slate-200 rounded-lg md:rounded-xl" onClick={handlePrev} disabled={mcqIndex === 0}>
                   <ChevronLeft className="w-4 h-4 md:mr-2" /> 
                   <span className="hidden sm:inline">{t('previous')}</span>
                 </Button>
                 <Button variant="ghost" className={cn("h-10 md:h-11 px-3 md:px-4 text-[11px] md:text-sm font-bold transition-all rounded-lg md:rounded-xl", markedForReview.has(mcqIndex) ? "text-purple-600 bg-purple-50" : "text-slate-500")} onClick={toggleMarkForReview}>
                   <Bookmark className={cn("w-4 h-4 md:mr-2", markedForReview.has(mcqIndex) && "fill-current")} /> 
                   <span className="hidden sm:inline">{t('mark_for_review')}</span>
                   <span className="sm:hidden">{markedForReview.has(mcqIndex) ? 'Marked' : 'Mark'}</span>
                 </Button>
               </div>
               <div className="flex items-center gap-3">
                 <Button 
                    className="h-10 md:h-11 px-6 md:px-8 text-[11px] md:text-sm font-bold bg-indigo-600 hover:bg-indigo-700 text-white shadow-lg shadow-indigo-100 rounded-lg md:rounded-xl" 
                    onClick={handleNext}
                    disabled={mcqIndex === mcqQuestions.length - 1}
                  >
                    {t('save_next')} <ChevronRight className="w-4 h-4 ml-2" />
                  </Button>
               </div>
            </footer>
          </main>
        </div>
      </div>
    );
  }

  // MOCK CONSULTATION STAGE
  const activePersona = test.config?.personas?.[personaIndex] || {};
  const formattedDob = activePersona.dob
    ? new Date(activePersona.dob).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : 'Not specified';

  return (
    <div className="h-[100dvh] bg-slate-50 flex flex-col md:flex-row overflow-hidden">
        <aside className="w-full md:w-80 shrink-0 bg-[#0f172a] border-r border-white/10 p-6 flex flex-col gap-6 text-white overflow-y-auto">
          <div className="flex items-center gap-3 text-indigo-400">
            <Stars className="w-6 h-6" />
            <h2 className="font-serif text-lg font-bold">Audition Metadata</h2>
          </div>
          <div className="p-5 bg-white/5 rounded-2xl border border-white/10">
            <h4 className="text-[10px] font-bold uppercase tracking-widest text-indigo-400 mb-3">Client Birth Details</h4>
            <div className="space-y-2.5 text-xs">
              <div className="flex justify-between border-b border-white/5 pb-2"><span className="text-white/40">DOB</span><span className="text-white font-medium">{formattedDob}</span></div>
              <div className="flex justify-between border-b border-white/5 pb-2"><span className="text-white/40">TOB</span><span className="text-white font-medium">{activePersona.tob || '12:00'}</span></div>
              <div className="flex justify-between"><span className="text-white/40">POB</span><span className="text-white font-medium">{activePersona.pob || 'Mumbai'}</span></div>
            </div>
          </div>
          {chartLoading ? <div className="flex-1 flex flex-col items-center justify-center gap-3"><Loader2 className="w-8 h-8 animate-spin text-indigo-400" /><p className="text-[10px] uppercase font-bold tracking-widest text-indigo-400">Mapping Stars...</p></div> : chart ? (
            <div className="space-y-4 animate-in fade-in slide-in-from-left-4">
              <div className="p-5 bg-white/5 rounded-2xl border border-white/10">
                <h4 className="text-[10px] font-bold uppercase tracking-widest text-indigo-400 mb-4">Cosmic Profile</h4>
                <div className="space-y-3 font-serif text-xs">
                   <div className="flex justify-between border-b border-white/5 pb-2"><span className="text-white/40">Ascendant</span><span className="text-white">{chart.ascendant || 'Lagna'}</span></div>
                   <div className="flex justify-between border-b border-white/5 pb-2"><span className="text-white/40">Sun Sign</span><span className="text-white">{chart.sun || '—'}</span></div>
                   <div className="flex justify-between border-b border-white/5 pb-2"><span className="text-white/40">Moon Sign</span><span className="text-white">{chart.moon || '—'}</span></div>
                   <div className="flex justify-between"><span className="text-white/40">Mahadasha</span><span className="text-white">{chart.mahadasha || '—'}</span></div>
                </div>
              </div>
            </div>
          ) : <div className="flex-1 flex items-center justify-center p-8 text-center text-sm italic text-white/20">Chart alignment will manifest here upon session start.</div>}
        </aside>

        <main className="flex-1 flex flex-col bg-white min-h-0">
          <header className="h-20 bg-white border-b border-slate-100 flex items-center justify-between px-4 md:px-8 shrink-0">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-indigo-600 flex items-center justify-center text-white font-bold text-xl shadow-lg ring-4 ring-indigo-50">{activePersona.name?.[0] || 'C'}</div>
              <div>
                <h3 className="text-lg font-bold text-slate-900">{activePersona.name || 'Client'}</h3>
                <p className="text-[10px] uppercase font-bold tracking-widest text-indigo-500">Stage {personaIndex + 1} of {test.config.personas.length}</p>
              </div>
            </div>
            <div className="flex items-center gap-4">
               <div className="flex items-center gap-2 text-slate-900 font-bold"><Clock className="w-5 h-5 text-indigo-500" />{Math.floor(timeLeft / 60)}:{(timeLeft % 60).toString().padStart(2, '0')}</div>
               {sessionActive && <Button variant="outline" className="border-red-200 text-red-500 hover:bg-red-50" onClick={handleEndSession} disabled={finishingTest}>{finishingTest ? 'FINISHING...' : 'END SESSION'}</Button>}
            </div>
          </header>

          {(mockError || aiGreetingError) && (
            <div className="mx-4 md:mx-8 mt-4 p-3.5 bg-rose-50 border border-rose-200 rounded-xl flex items-center justify-between gap-3 text-rose-700 text-sm shrink-0">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{mockError || aiGreetingError}</span>
              </div>
              {!sessionActive && (
                <Button variant="outline" size="sm" onClick={startSession} disabled={chartLoading} className="border-rose-200 text-rose-700 hover:bg-rose-100 shrink-0">
                  Retry
                </Button>
              )}
            </div>
          )}

          <div className="flex-1 flex flex-col min-h-0">
             {!sessionActive && !messages.length ? (
               <div className="flex-1 flex items-center justify-center p-8">
                 <div className="max-w-md w-full text-center space-y-8 animate-in fade-in zoom-in-95">
                   <div className="w-20 h-20 bg-indigo-50 rounded-full flex items-center justify-center mx-auto text-indigo-600"><Stars className="w-10 h-10" /></div>
                   <div className="space-y-2">
                     <h2 className="text-3xl font-bold text-slate-900 font-serif">A Soul Seeks Guidance</h2>
                     <p className="text-slate-500">Consultation #{personaIndex + 1}. The AI Proctor is observing your empathy, communication, and ethics (behavioral review only).</p>
                   </div>
                   <Button className="w-full h-14 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-xl shadow-indigo-100 disabled:opacity-60" onClick={startSession} disabled={chartLoading}>
                     {chartLoading ? 'Preparing Session...' : 'Initialize Session'}
                   </Button>
                 </div>
               </div>
             ) : (
               <>
                 <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 md:px-8 py-6 md:py-10 space-y-6">
                    {messages.map((m, i) => (
                      <div key={i} className={cn("flex max-w-[80%]", m.role === 'astrologer' ? "ml-auto flex-row-reverse" : "mr-auto")}>
                        <div className={cn("p-5 rounded-2xl text-sm leading-relaxed", m.role === 'astrologer' ? "bg-indigo-600 text-white rounded-tr-none shadow-lg shadow-indigo-100" : "bg-slate-100 text-slate-800 rounded-tl-none")}>{m.message}</div>
                      </div>
                    ))}
                    {isTyping && <div className="flex mr-auto"><div className="bg-slate-100 p-4 rounded-xl rounded-tl-none animate-pulse"><Loader2 className="w-4 h-4 animate-spin text-slate-400" /></div></div>}
                 </div>
                 <div className="p-4 md:p-8 border-t border-slate-100 bg-slate-50/30 shrink-0">
                    <div className="bg-white border border-slate-200 p-2 flex gap-2 rounded-2xl shadow-sm focus-within:ring-2 ring-indigo-100 transition-all">
                       <Input placeholder="Respond to the client..." className="flex-1 border-none bg-transparent shadow-none focus-visible:ring-0 text-slate-900 h-14" value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && handleSend()} disabled={isTyping || !sessionActive} />
                       <Button className="h-14 w-14 bg-indigo-600 text-white rounded-xl shadow-lg shadow-indigo-100" onClick={handleSend} disabled={isTyping || !sessionActive || !input.trim()}><Send className="w-6 h-6" /></Button>
                    </div>
                 </div>
               </>
             )}
          </div>
        </main>
    </div>
  );
}
