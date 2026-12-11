import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Mic, MicOff, PanelLeftClose, Radio, Send, Volume2, VolumeX } from 'lucide-react';
import LogoShootingStar from './LogoShootingStar';

export type VoiceOrbState = 'idle' | 'listening' | 'thinking' | 'speaking';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export interface AgentVoiceSlideProps {
  open: boolean;
  onToggleOpen: (open: boolean) => void;
  agentTitle: string;
  isBusy: boolean;
  lastAgentReply?: string;
  onSubmitVoicePrompt: (text: string) => Promise<string | void>;
}

const BAR_WEIGHTS = [0.28, 0.42, 0.65, 0.82, 0.54, 0.91, 0.72, 0.98, 0.62, 0.85, 0.94, 0.76, 1.0, 0.84, 0.92, 0.68, 0.96, 0.79, 0.88, 0.56, 0.81, 0.64, 0.45, 0.3];

export const AgentVoiceSlide: React.FC<AgentVoiceSlideProps> = ({ open, onToggleOpen, agentTitle, isBusy, lastAgentReply, onSubmitVoicePrompt }) => {
  const [orbState, setOrbState] = useState<VoiceOrbState>('idle');
  const [mutedSpeech, setMutedSpeech] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [manualInput, setManualInput] = useState('');
  const [waveTick, setWaveTick] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [voiceHint, setVoiceHint] = useState<string>('Appuyez sur le micro pour démarrer la discussion vocale');

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const transcriptRef = useRef('');

  const effectiveState: VoiceOrbState = isBusy ? 'thinking' : orbState;

  // Animate visual sound waves smoothly whenever session is active
  useEffect(() => {
    if (effectiveState === 'idle') return undefined;
    const interval = window.setInterval(() => {
      setWaveTick((t) => (t + 1) % 360);
    }, 75);
    return () => window.clearInterval(interval);
  }, [effectiveState]);

  const stopAudioMonitor = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((tr) => tr.stop());
      mediaStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    setMicLevel(0);
  }, []);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore cleanup errors
      }
      stopAudioMonitor();
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [stopAudioMonitor]);

  const speakResponse = useCallback(
    (text: string) => {
      if (mutedSpeech || !text || typeof window === 'undefined' || !('speechSynthesis' in window)) {
        setOrbState('idle');
        return;
      }
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'fr-FR';
        utterance.rate = 1.02;
        utterance.onstart = () => setOrbState('speaking');
        utterance.onend = () => setOrbState('idle');
        utterance.onerror = () => setOrbState('idle');
        setOrbState('speaking');
        window.speechSynthesis.speak(utterance);
      } catch {
        setOrbState('idle');
      }
    },
    [mutedSpeech]
  );

  const sendTranscriptToAgent = useCallback(
    async (prompt: string) => {
      const clean = prompt.trim();
      if (!clean) {
        setOrbState('idle');
        return;
      }
      setOrbState('thinking');
      setVoiceHint('Analyse et réponse en cours…');
      try {
        const reply = await onSubmitVoicePrompt(clean);
        if (typeof reply === 'string' && reply.trim()) {
          setVoiceHint('Réponse vocale prête');
          speakResponse(reply);
        } else {
          setOrbState('idle');
          setVoiceHint('Appuyez sur le micro pour continuer');
        }
      } catch {
        setOrbState('idle');
        setVoiceHint('Impossible de joindre l’agent pour le moment');
      }
    },
    [onSubmitVoicePrompt, speakResponse]
  );

  const stopListening = useCallback(
    (submitPending = false) => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore stop errors
      }
      recognitionRef.current = null;
      stopAudioMonitor();
      const pending = transcriptRef.current.trim();
      transcriptRef.current = '';
      if (submitPending && pending) {
        void sendTranscriptToAgent(pending);
      } else {
        setOrbState('idle');
        setVoiceHint('Appuyez sur le micro pour parler');
      }
    },
    [sendTranscriptToAgent, stopAudioMonitor]
  );

  const startListening = useCallback(async () => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const RecognitionCtor = win.SpeechRecognition || win.webkitSpeechRecognition;

    // Try Web Audio API microphone volume monitor for real-time sound waves
    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaStreamRef.current = stream;
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioCtxRef.current = ctx;
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          src.connect(analyser);
          const data = new Uint8Array(analyser.frequencyBinCount);
          const updateLevel = () => {
            analyser.getByteFrequencyData(data);
            const avg = data.reduce((s, v) => s + v, 0) / Math.max(1, data.length);
            setMicLevel(Math.min(1, avg / 95));
            rafRef.current = requestAnimationFrame(updateLevel);
          };
          updateLevel();
        }
      } catch {
        // Microphone blocked in iframe or unavailable — animated simulation still drives waves smoothly
      }
    }

    if (!RecognitionCtor) {
      setOrbState('listening');
      setVoiceHint('Reconnaissance vocale navigateur indisponible — saisissez votre phrase ci-dessous');
      return;
    }

    try {
      const rec = new RecognitionCtor();
      rec.lang = 'fr-FR';
      rec.continuous = false;
      rec.interimResults = true;
      transcriptRef.current = '';
      setLiveTranscript('');
      setOrbState('listening');
      setVoiceHint('Écoute vocale active… parlez maintenant');

      rec.onresult = (ev) => {
        let finalText = '';
        let interimText = '';
        for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
          const chunk = ev.results[i][0]?.transcript || '';
          if (ev.results[i].isFinal) finalText += chunk;
          else interimText += chunk;
        }
        const combined = (finalText || interimText).trim();
        transcriptRef.current = combined;
        setLiveTranscript(combined);
        if (finalText.trim()) {
          stopListening(true);
        }
      };

      rec.onerror = () => {
        stopAudioMonitor();
        setOrbState('idle');
        setVoiceHint('Micro bloqué ou non détecté — utilisez la zone vocale texte ci-dessous');
      };

      rec.onend = () => {
        stopAudioMonitor();
        const remaining = transcriptRef.current.trim();
        if (remaining) {
          transcriptRef.current = '';
          void sendTranscriptToAgent(remaining);
        } else {
          setOrbState((prev) => (prev === 'listening' ? 'idle' : prev));
        }
      };

      recognitionRef.current = rec;
      rec.start();
    } catch {
      stopAudioMonitor();
      setOrbState('idle');
      setVoiceHint('Impossible de démarrer la reconnaissance vocale');
    }
  }, [sendTranscriptToAgent, stopAudioMonitor, stopListening]);

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = manualInput.trim();
    if (!clean || isBusy) return;
    setManualInput('');
    setLiveTranscript(clean);
    await sendTranscriptToAgent(clean);
  };

  if (!open) {
    return (
      <aside className='w-11 shrink-0 rounded-2xl border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] flex flex-col items-center justify-between py-2.5 select-none'>
        <div className='flex flex-col items-center gap-3'>
          <button type='button' onClick={() => onToggleOpen(true)} title='Déplier Discussion vocale' className='w-7 h-7 rounded-lg border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] hover:bg-[var(--cp-sidebar-hover)] flex items-center justify-center text-[var(--cp-text-primary)] cursor-pointer'>
            <ChevronRight className='w-3.5 h-3.5' />
          </button>
          <Radio className='w-4 h-4 text-[var(--cp-accent-bg)]' />
          <span className='text-[11px] font-semibold text-[var(--cp-text-secondary)] tracking-wide whitespace-nowrap' style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)' }}>
            Discussion vocale
          </span>
        </div>
        <button type='button' onClick={() => onToggleOpen(true)} title='Ouvrir le mode vocal' className='w-7 h-7 rounded-lg cp-accent-btn flex items-center justify-center cursor-pointer'>
          <Mic className='w-3.5 h-3.5' />
        </button>
      </aside>
    );
  }

  const isWaveActive = effectiveState === 'listening' || effectiveState === 'speaking' || effectiveState === 'thinking';
  const amplitudeBoost = effectiveState === 'listening' ? Math.max(0.45, micLevel * 1.4) : effectiveState === 'speaking' ? 0.92 : effectiveState === 'thinking' ? 0.55 : 0.16;

  return (
    <aside className='w-[330px] sm:w-[370px] shrink-0 rounded-2xl border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] flex flex-col min-h-0 overflow-hidden'>
      {/* Header */}
      <div className='shrink-0 px-3.5 py-2.5 border-b border-[var(--cp-border-subtle)] flex items-center justify-between gap-2'>
        <div className='flex items-center gap-2 min-w-0'>
          <Radio className='w-4 h-4 text-[var(--cp-accent-bg)] shrink-0' />
          <div className='min-w-0'>
            <div className='text-xs font-semibold text-[var(--cp-text-primary)] truncate'>Discussion vocale</div>
            <div className='text-[11px] text-[var(--cp-text-muted)] truncate'>{agentTitle}</div>
          </div>
        </div>
        <div className='flex items-center gap-1 shrink-0'>
          <button
            type='button'
            onClick={() => {
              const nextMuted = !mutedSpeech;
              setMutedSpeech(nextMuted);
              if (nextMuted && typeof window !== 'undefined' && 'speechSynthesis' in window) {
                window.speechSynthesis.cancel();
                setOrbState((s) => (s === 'speaking' ? 'idle' : s));
              }
            }}
            title={mutedSpeech ? 'Réactiver la voix de synthèse' : 'Couper le son de la réponse vocale'}
            className='p-1.5 rounded-lg border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] hover:bg-[var(--cp-sidebar-hover)] text-[var(--cp-text-secondary)] cursor-pointer'
          >
            {mutedSpeech ? <VolumeX className='w-3.5 h-3.5' /> : <Volume2 className='w-3.5 h-3.5' />}
          </button>
          <button type='button' onClick={() => onToggleOpen(false)} title='Replier Discussion vocale' className='p-1.5 rounded-lg border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] hover:bg-[var(--cp-sidebar-hover)] text-[var(--cp-text-secondary)] cursor-pointer'>
            <PanelLeftClose className='w-3.5 h-3.5' />
          </button>
        </div>
      </div>

      {/* ChatGPT-Voice-Style Orb Stage with Large Shooting Star & Acoustic Waves */}
      <div className='flex-1 min-h-0 flex flex-col justify-between p-4 bg-gradient-to-b from-[var(--cp-canvas-bg)]/40 via-[var(--cp-surface-bg)] to-[var(--cp-canvas-bg)]/60 overflow-y-auto'>
        <div className='text-center space-y-1'>
          <div className='text-xs font-semibold text-[var(--cp-text-primary)]'>
            {effectiveState === 'listening' ? 'Écoute en cours…' : effectiveState === 'thinking' ? 'Réflexion de l’agent…' : effectiveState === 'speaking' ? 'L’agent vous répond…' : 'Mode vocal prêt'}
          </div>
          <p className='text-[11px] text-[var(--cp-text-muted)] leading-snug'>{voiceHint}</p>
        </div>

        {/* Center Shooting Star Orb + Layered Expanding Waves */}
        <div className='relative flex items-center justify-center py-8 my-2'>
          {/* Concentric Expanding Acoustic Rings */}
          <div
            aria-hidden='true'
            className={`absolute rounded-full border transition-all duration-300 ${effectiveState === 'listening' ? 'border-amber-400/45 animate-ping' : effectiveState === 'speaking' ? 'border-sky-400/45 animate-ping' : 'border-[var(--cp-border-subtle)]/40'}`}
            style={{
              width: `${176 + amplitudeBoost * 44}px`,
              height: `${176 + amplitudeBoost * 44}px`,
              animationDuration: effectiveState === 'speaking' ? '1.8s' : '2.4s',
            }}
          />
          <div
            aria-hidden='true'
            className='absolute rounded-full border transition-all duration-150'
            style={{
              width: `${160 + (isWaveActive ? Math.sin(waveTick * 0.25) * 12 + amplitudeBoost * 24 : 8)}px`,
              height: `${160 + (isWaveActive ? Math.sin(waveTick * 0.25) * 12 + amplitudeBoost * 24 : 8)}px`,
              borderColor: effectiveState === 'speaking' ? 'rgba(56, 189, 248, 0.45)' : 'rgba(245, 158, 11, 0.35)',
              boxShadow: isWaveActive ? '0 0 36px rgba(245, 158, 11, 0.22)' : '0 0 18px rgba(245, 158, 11, 0.08)',
            }}
          />
          <div
            aria-hidden='true'
            className='absolute rounded-full transition-all duration-200'
            style={{
              width: '150px',
              height: '150px',
              background: effectiveState === 'speaking' ? 'radial-gradient(circle, rgba(56,189,248,0.18) 0%, rgba(245,158,11,0.08) 55%, transparent 75%)' : 'radial-gradient(circle, rgba(245,158,11,0.20) 0%, rgba(234,88,12,0.06) 55%, transparent 75%)',
            }}
          />

          {/* Large Shooting Star Center Logo */}
          <div
            onClick={() => {
              if (effectiveState === 'listening') stopListening(true);
              else if (effectiveState === 'idle') void startListening();
            }}
            role='button'
            tabIndex={0}
            aria-label={effectiveState === 'listening' ? 'Arrêter la dictée vocale' : 'Démarrer la discussion vocale'}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (effectiveState === 'listening') stopListening(true);
                else if (effectiveState === 'idle') void startListening();
              }
            }}
            className='relative z-10 cursor-pointer transition-transform duration-200 hover:scale-[1.03] active:scale-[0.98] rounded-full'
          >
            <LogoShootingStar size='xl' />
          </div>
        </div>

        {/* Dynamic Sound Wave Equalizer */}
        <div className='space-y-3'>
          <div className='h-12 flex items-center justify-center gap-1 px-2' aria-hidden='true'>
            {BAR_WEIGHTS.map((weight, idx) => {
              const phase = waveTick * 0.32 + idx * 0.48;
              const wave = isWaveActive ? 0.35 + 0.65 * Math.abs(Math.sin(phase)) : 0.14;
              const heightPct = Math.max(12, Math.min(100, Math.round(weight * wave * amplitudeBoost * 105)));
              return (
                <span
                  key={idx}
                  className='w-1 rounded-full transition-all duration-100'
                  style={{
                    height: `${heightPct}%`,
                    backgroundColor: effectiveState === 'speaking' ? '#38bdf8' : effectiveState === 'listening' ? '#f59e0b' : 'var(--cp-border-strong)',
                    opacity: isWaveActive ? 0.92 : 0.45,
                  }}
                />
              );
            })}
          </div>

          {/* Live Transcript / Last Agent Summary */}
          {(liveTranscript || lastAgentReply) && (
            <div className='rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-3 py-2 text-[11px] space-y-1 max-h-24 overflow-y-auto'>
              {liveTranscript && (
                <div className='text-[var(--cp-text-primary)] font-medium truncate' title={liveTranscript}>
                  Vous : « {liveTranscript} »
                </div>
              )}
              {lastAgentReply && <div className='text-[var(--cp-text-muted)] line-clamp-2'>{lastAgentReply}</div>}
            </div>
          )}

          {/* Primary Mic Toggle + Fallback Spoken Prompt Input */}
          <div className='flex items-center justify-center gap-2.5'>
            {effectiveState === 'listening' ? (
              <button type='button' onClick={() => stopListening(true)} className='inline-flex items-center gap-2 rounded-full bg-red-600 hover:bg-red-700 text-white px-5 py-2.5 text-xs font-semibold shadow-sm cursor-pointer'>
                <MicOff className='w-4 h-4' />
                <span>Terminer</span>
              </button>
            ) : (
              <button type='button' disabled={isBusy} onClick={() => void startListening()} className='inline-flex items-center gap-2 rounded-full cp-accent-btn px-5 py-2.5 text-xs font-semibold shadow-sm disabled:opacity-45 cursor-pointer'>
                <Mic className='w-4 h-4' />
                <span>Parler à l’agent</span>
              </button>
            )}
          </div>

          <form onSubmit={(e) => void handleManualSubmit(e)} className='flex items-center gap-1.5 rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-2.5 py-1.5'>
            <input type='text' value={manualInput} onChange={(e) => setManualInput(e.target.value)} placeholder='Ou simuler une commande vocale…' className='flex-1 min-w-0 bg-transparent text-xs text-[var(--cp-text-primary)] placeholder:text-[var(--cp-text-muted)] focus:outline-none' />
            <button type='submit' disabled={!manualInput.trim() || isBusy} aria-label='Envoyer commande vocale' className='p-1.5 rounded-lg cp-accent-btn disabled:opacity-40 cursor-pointer shrink-0'>
              <Send className='w-3.5 h-3.5' />
            </button>
          </form>
        </div>
      </div>
    </aside>
  );
};

export default AgentVoiceSlide;
