import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, Check, GitBranch, Layers, Plus, RefreshCw, RotateCcw, Save, Sliders, Sparkles, Trash2 } from 'lucide-react';
import { adminApi, onboardingApi } from '../api';
import { DEFAULT_ONBOARDING_ROUTING_CONFIG } from '../data/onboardingRouting';
import type { OnboardingRoutingConfig, OnboardingRoutingStepConfig, OnboardingScenarioBranchConfig, OnboardingScenarioId } from '../types/clientWorkflow';

const TARGET_TAB_OPTIONS = [
  { id: 'profil', label: '03. Profil' },
  { id: 'besoins', label: '04. Besoins (Parcours & Agent)' },
  { id: 'etude', label: '05. Étude de cas' },
  { id: 'documents', label: '06. Documents entrants' },
  { id: 'commandes', label: '07. Commandes' },
  { id: 'execution', label: '08. Exécution (Atelier)' },
  { id: 'integration', label: '09. Intégration commandes' },
  { id: 'update', label: '10. Update des commandes' },
  { id: 'sequentiel', label: '11. Workflow séquentiel' },
  { id: 'menu', label: '12. Workflow Menu (Validation)' },
];

export const AdminOnboardingRoutingTab: React.FC = () => {
  const [config, setConfig] = useState<OnboardingRoutingConfig>(() => JSON.parse(JSON.stringify(DEFAULT_ONBOARDING_ROUTING_CONFIG)) as OnboardingRoutingConfig);
  const [selectedBranchId, setSelectedBranchId] = useState<OnboardingScenarioId>('scenario_2');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    onboardingApi
      .getRouting()
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.routingConfig && Array.isArray(res.routingConfig.branches) && res.routingConfig.branches.length > 0) {
          setConfig(res.routingConfig);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedBranch: OnboardingScenarioBranchConfig = config.branches.find((b) => b.id === selectedBranchId) || config.branches[0];

  const updateBranch = (branchId: OnboardingScenarioId, updater: (b: OnboardingScenarioBranchConfig) => OnboardingScenarioBranchConfig) => {
    setConfig((prev) => ({
      ...prev,
      branches: prev.branches.map((b) => (b.id === branchId ? updater(b) : b)),
    }));
    setFeedback(null);
  };

  const handleMoveStep = (branchId: OnboardingScenarioId, index: number, direction: -1 | 1) => {
    updateBranch(branchId, (branch) => {
      const targetIdx = index + direction;
      if (targetIdx < 0 || targetIdx >= branch.steps.length) return branch;
      const nextSteps = [...branch.steps];
      const [moved] = nextSteps.splice(index, 1);
      nextSteps.splice(targetIdx, 0, moved);
      return {
        ...branch,
        steps: nextSteps.map((s, idx) => ({ ...s, order: idx + 1 })),
      };
    });
  };

  const handleUpdateStep = (branchId: OnboardingScenarioId, stepId: string, patch: Partial<OnboardingRoutingStepConfig>) => {
    updateBranch(branchId, (branch) => ({
      ...branch,
      steps: branch.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
    }));
  };

  const handleAddStep = (branchId: OnboardingScenarioId) => {
    updateBranch(branchId, (branch) => {
      const nextStep: OnboardingRoutingStepConfig = {
        id: `step_${Date.now().toString(36)}`,
        order: branch.steps.length + 1,
        title: `Nouvelle étape ${branch.steps.length + 1}`,
        description: 'Décrivez l’action effectuée à cette étape.',
        targetTab: 'menu',
        conditionNote: 'Condition personnalisée',
      };
      return {
        ...branch,
        steps: [...branch.steps, nextStep],
      };
    });
  };

  const handleDeleteStep = (branchId: OnboardingScenarioId, stepId: string) => {
    updateBranch(branchId, (branch) => ({
      ...branch,
      steps: branch.steps.filter((s) => s.id !== stepId).map((s, idx) => ({ ...s, order: idx + 1 })),
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await adminApi.updateOnboardingRouting({
        ...config,
        updatedAt: Date.now(),
      });
      if (res.success && res.routingConfig) {
        setConfig(res.routingConfig);
      }
      setFeedback('Configuration du routing séquentiel enregistrée et activée pour les parcours client.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.');
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = () => {
    setConfig(JSON.parse(JSON.stringify(DEFAULT_ONBOARDING_ROUTING_CONFIG)) as OnboardingRoutingConfig);
    setFeedback('Modèle par défaut restauré (cliquez sur Enregistrer pour publier).');
  };

  if (loading) {
    return (
      <div className='py-12 flex items-center justify-center gap-2 text-xs text-[var(--cp-text-muted)]'>
        <RefreshCw className='w-4 h-4 animate-spin' />
        <span>Chargement du graphe de routing onboarding...</span>
      </div>
    );
  }

  return (
    <div className='space-y-5'>
      {/* Header & Save Bar */}
      <section className='cp-surface rounded-2xl border p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4'>
        <div className='space-y-1 max-w-2xl'>
          <div className='flex items-center gap-2'>
            <GitBranch className='w-4 h-4 text-[var(--cp-accent-bg)]' />
            <h2 className='text-sm sm:text-base font-semibold text-[var(--cp-text-primary)]'>Scénario Onboarding &amp; Routing Séquentiel</h2>
          </div>
          <p className='text-xs text-[var(--cp-text-muted)]'>
            Visualisez l’arbre décisionnel selon les conditions utilisateur dans <strong>04. Besoins</strong> et configurez l’enchaînement séquentiel des étapes pour chacun des 3 scénarios.
          </p>
        </div>

        <div className='flex items-center gap-2 flex-wrap'>
          <button type='button' onClick={handleResetDefaults} className='inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] hover:bg-[var(--cp-sidebar-hover)] text-xs font-medium text-[var(--cp-text-primary)] cursor-pointer'>
            <RotateCcw className='w-3.5 h-3.5' />
            <span>Réinitialiser défaut</span>
          </button>
          <button type='button' disabled={saving} onClick={() => void handleSave()} className='inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl cp-accent-btn text-xs font-semibold disabled:opacity-50 cursor-pointer'>
            <Save className='w-3.5 h-3.5' />
            <span>{saving ? 'Enregistrement...' : 'Enregistrer le routing'}</span>
          </button>
        </div>
      </section>

      {error && <div className='p-3 rounded-xl border border-red-500/30 bg-red-500/10 text-xs text-red-700 dark:text-red-300'>{error}</div>}
      {feedback && (
        <div className='p-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2'>
          <Check className='w-4 h-4 shrink-0' />
          <span>{feedback}</span>
        </div>
      )}

      {/* Visual Conditional Flowchart */}
      <section className='cp-surface rounded-2xl border p-4 sm:p-5 space-y-4'>
        <div className='flex items-center justify-between gap-2 flex-wrap'>
          <div className='flex items-center gap-2'>
            <Sparkles className='w-4 h-4 text-[var(--cp-accent-bg)]' />
            <h3 className='text-xs sm:text-sm font-semibold text-[var(--cp-text-primary)]'>Graphe visuel des scénarios conditionnels &amp; étapes suivies</h3>
          </div>
          <span className='text-[11px] text-[var(--cp-text-muted)]'>Cliquez sur une branche pour modifier son routage séquentiel ci-dessous</span>
        </div>

        {/* Trunk: Entry -> Profil Métier & Périodicité -> Besoin Decision */}
        <div className='flex flex-col items-center gap-2 py-2 overflow-x-auto'>
          <div className='flex flex-wrap items-center justify-center gap-2'>
            <div className='rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] px-3.5 py-2 text-center min-w-[175px]'>
              <div className='text-[10px] font-mono text-[var(--cp-text-muted)]'>POINT D’ENTRÉE</div>
              <div className='text-xs font-semibold text-[var(--cp-text-primary)]'>03. Profil &amp; Identité</div>
            </div>
            <ArrowRight className='w-4 h-4 text-[var(--cp-text-muted)] shrink-0' />
            <div className='rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] px-3.5 py-2 text-center min-w-[205px]'>
              <div className='text-[10px] font-mono text-[var(--cp-text-muted)]'>CADRAGE INITIAL</div>
              <div className='text-xs font-semibold text-[var(--cp-text-primary)]'>Profil métier + Périodicité</div>
              <div className='text-[10.5px] text-[var(--cp-text-muted)]'>Ponctuel (A/M/H/J) ou Mission</div>
            </div>
            <ArrowRight className='w-4 h-4 text-[var(--cp-text-muted)] shrink-0' />
            <div className='rounded-xl border-2 border-[var(--cp-accent-bg)] bg-[var(--cp-accent-soft-bg)] px-4 py-2 text-center min-w-[230px]'>
              <div className='text-[10px] font-mono font-semibold text-[var(--cp-accent-bg)]'>NŒUD DE DÉCISION · 04. BESOINS</div>
              <div className='text-xs font-bold text-[var(--cp-text-primary)]'>{config.needsQuestionTitle}</div>
              <div className='text-[10.5px] text-[var(--cp-text-secondary)] truncate max-w-[240px]'>{config.needsQuestionPrompt}</div>
            </div>
          </div>

          <div className='h-5 w-px bg-[var(--cp-border-strong)]' />

          {/* 3 Conditional Branches */}
          <div className='grid grid-cols-1 lg:grid-cols-3 gap-3.5 w-full'>
            {config.branches.map((branch) => {
              const isSelected = branch.id === selectedBranch.id;
              return (
                <div
                  key={branch.id}
                  role='button'
                  tabIndex={0}
                  onClick={() => setSelectedBranchId(branch.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedBranchId(branch.id);
                    }
                  }}
                  className={`rounded-2xl border p-3.5 text-left transition-all cursor-pointer flex flex-col gap-3 ${isSelected ? 'border-[var(--cp-accent-bg)] bg-[var(--cp-canvas-bg)] ring-2 ring-[var(--cp-accent-bg)]/20' : 'border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] hover:border-[var(--cp-border-strong)]'} ${!branch.enabled ? 'opacity-60' : ''}`}
                >
                  <div className='flex items-start justify-between gap-2'>
                    <div className='space-y-1 min-w-0'>
                      <div className='flex items-center gap-1.5 flex-wrap'>
                        <span className='inline-block w-2.5 h-2.5 rounded-full shrink-0' style={{ backgroundColor: branch.accentColor }} />
                        <span className='font-mono text-[10.5px] font-bold text-[var(--cp-accent-bg)]'>{branch.code}</span>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-semibold ${branch.enabled ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-zinc-500/15 text-zinc-500'}`}>
                          {branch.enabled ? 'Actif' : 'Désactivé'}
                        </span>
                      </div>
                      <h4 className='text-xs font-semibold text-[var(--cp-text-primary)] leading-snug'>{branch.title}</h4>
                    </div>
                  </div>

                  {/* Condition box */}
                  <div className='rounded-lg border border-dashed border-[var(--cp-border-strong)] bg-[var(--cp-surface-bg)] px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--cp-text-secondary)]'>
                    {branch.conditionExpression}
                  </div>

                  {/* Sequential steps chain */}
                  <div className='space-y-1.5 flex-1'>
                    {branch.steps.map((step, sIdx) => {
                      const tabLabel = TARGET_TAB_OPTIONS.find((t) => t.id === step.targetTab)?.label || step.targetTab;
                      return (
                        <div key={step.id} className='flex flex-col items-stretch'>
                          <div className='rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-2.5 py-2 space-y-0.5'>
                            <div className='flex items-center justify-between gap-1.5'>
                              <span className='text-[11px] font-semibold text-[var(--cp-text-primary)] truncate'>
                                {sIdx + 1}. {step.title}
                              </span>
                              <span className='shrink-0 font-mono text-[9.5px] px-1.5 py-0.5 rounded bg-[var(--cp-sidebar-bg)] text-[var(--cp-text-muted)]'>
                                {tabLabel.split('.')[0]}
                              </span>
                            </div>
                            <p className='text-[10.5px] text-[var(--cp-text-muted)] leading-snug'>{step.description}</p>
                            {step.conditionNote && <div className='text-[10px] text-[var(--cp-accent-bg)] font-medium'>↳ {step.conditionNote}</div>}
                          </div>
                          {sIdx < branch.steps.length - 1 && (
                            <div className='flex justify-center py-0.5'>
                              <ArrowDown className='w-3 h-3 text-[var(--cp-text-muted)]' />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Sequential Routing Editor for Selected Scenario */}
      <section className='cp-surface rounded-2xl border p-4 sm:p-5 space-y-4'>
        <div className='flex flex-wrap items-center justify-between gap-3 border-b border-[var(--cp-border-subtle)] pb-3'>
          <div className='flex items-center gap-2'>
            <Sliders className='w-4 h-4 text-[var(--cp-accent-bg)]' />
            <h3 className='text-xs sm:text-sm font-semibold text-[var(--cp-text-primary)]'>Éditeur de routing séquentiel · {selectedBranch.title}</h3>
          </div>

          <div className='flex items-center gap-2'>
            <label className='inline-flex items-center gap-1.5 text-xs font-medium text-[var(--cp-text-primary)] cursor-pointer'>
              <input type='checkbox' checked={selectedBranch.enabled} onChange={(e) => updateBranch(selectedBranch.id, (b) => ({ ...b, enabled: e.target.checked }))} className='rounded border-[var(--cp-border-strong)]' />
              <span>Scénario activé</span>
            </label>
          </div>
        </div>

        {/* Global Question Settings */}
        <div className='grid grid-cols-1 md:grid-cols-2 gap-3 p-3 rounded-xl bg-[var(--cp-canvas-bg)] border border-[var(--cp-border-subtle)]'>
          <div>
            <label className='block text-[11px] font-medium text-[var(--cp-text-secondary)] mb-1'>Titre de l’étape de décision (04. Besoins)</label>
            <input type='text' value={config.needsQuestionTitle} onChange={(e) => setConfig((prev) => ({ ...prev, needsQuestionTitle: e.target.value }))} className='w-full rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-3 py-1.5 text-xs text-[var(--cp-text-primary)]' />
          </div>
          <div>
            <label className='block text-[11px] font-medium text-[var(--cp-text-secondary)] mb-1'>Question posée par l’agent pour router</label>
            <input type='text' value={config.needsQuestionPrompt} onChange={(e) => setConfig((prev) => ({ ...prev, needsQuestionPrompt: e.target.value }))} className='w-full rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-3 py-1.5 text-xs text-[var(--cp-text-primary)]' />
          </div>
        </div>

        {/* Branch Settings */}
        <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3'>
          <div>
            <label className='block text-[11px] font-medium text-[var(--cp-text-secondary)] mb-1'>Libellé bouton côté utilisateur</label>
            <input type='text' value={selectedBranch.optionLabel} onChange={(e) => updateBranch(selectedBranch.id, (b) => ({ ...b, optionLabel: e.target.value }))} className='w-full rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] px-3 py-1.5 text-xs text-[var(--cp-text-primary)]' />
          </div>
          <div>
            <label className='block text-[11px] font-medium text-[var(--cp-text-secondary)] mb-1'>Condition de déclenchement</label>
            <input type='text' value={selectedBranch.conditionExpression} onChange={(e) => updateBranch(selectedBranch.id, (b) => ({ ...b, conditionExpression: e.target.value }))} className='w-full rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] px-3 py-1.5 font-mono text-[11px] text-[var(--cp-text-primary)]' />
          </div>
          <div>
            <label className='block text-[11px] font-medium text-[var(--cp-text-secondary)] mb-1'>Onglet cible initial du scénario</label>
            <select value={selectedBranch.entryTab} onChange={(e) => updateBranch(selectedBranch.id, (b) => ({ ...b, entryTab: e.target.value }))} className='w-full rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] px-3 py-1.5 text-xs text-[var(--cp-text-primary)]'>
              {TARGET_TAB_OPTIONS.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Sequential Steps List */}
        <div className='space-y-2.5'>
          <div className='flex items-center justify-between gap-2'>
            <div className='flex items-center gap-1.5 text-xs font-semibold text-[var(--cp-text-primary)]'>
              <Layers className='w-3.5 h-3.5 text-[var(--cp-accent-bg)]' />
              <span>Étapes séquentielles suivantes ({selectedBranch.steps.length})</span>
            </div>
            <button type='button' onClick={() => handleAddStep(selectedBranch.id)} className='inline-flex items-center gap-1 px-3 py-1.5 rounded-xl cp-accent-btn text-xs font-semibold cursor-pointer'>
              <Plus className='w-3.5 h-3.5' />
              <span>Ajouter une étape</span>
            </button>
          </div>

          <div className='space-y-2'>
            {selectedBranch.steps.map((step, idx) => (
              <div key={step.id} className='rounded-xl border border-[var(--cp-border-subtle)] bg-[var(--cp-canvas-bg)] p-3 flex flex-col lg:flex-row lg:items-center gap-3'>
                <div className='flex items-center gap-1.5 shrink-0'>
                  <span className='w-6 h-6 rounded-lg bg-[var(--cp-accent-soft-bg)] text-[var(--cp-accent-soft-text)] font-mono text-xs font-bold flex items-center justify-center'>{idx + 1}</span>
                  <button type='button' disabled={idx === 0} onClick={() => handleMoveStep(selectedBranch.id, idx, -1)} className='p-1 rounded border border-[var(--cp-border-subtle)] disabled:opacity-35 hover:bg-[var(--cp-sidebar-hover)] cursor-pointer' title='Monter'>
                    <ArrowUp className='w-3 h-3' />
                  </button>
                  <button type='button' disabled={idx === selectedBranch.steps.length - 1} onClick={() => handleMoveStep(selectedBranch.id, idx, 1)} className='p-1 rounded border border-[var(--cp-border-subtle)] disabled:opacity-35 hover:bg-[var(--cp-sidebar-hover)] cursor-pointer' title='Descendre'>
                    <ArrowDown className='w-3 h-3' />
                  </button>
                </div>

                <div className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 flex-1'>
                  <input type='text' value={step.title} onChange={(e) => handleUpdateStep(selectedBranch.id, step.id, { title: e.target.value })} placeholder='Titre étape' className='rounded-lg border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-2.5 py-1.5 text-xs font-medium text-[var(--cp-text-primary)]' />
                  <input type='text' value={step.description} onChange={(e) => handleUpdateStep(selectedBranch.id, step.id, { description: e.target.value })} placeholder='Description' className='rounded-lg border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-2.5 py-1.5 text-xs text-[var(--cp-text-primary)]' />
                  <select value={step.targetTab} onChange={(e) => handleUpdateStep(selectedBranch.id, step.id, { targetTab: e.target.value })} className='rounded-lg border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-2.5 py-1.5 text-xs text-[var(--cp-text-primary)]'>
                    {TARGET_TAB_OPTIONS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <input type='text' value={step.conditionNote || ''} onChange={(e) => handleUpdateStep(selectedBranch.id, step.id, { conditionNote: e.target.value })} placeholder='Condition / Note de transition' className='rounded-lg border border-[var(--cp-border-subtle)] bg-[var(--cp-surface-bg)] px-2.5 py-1.5 text-xs text-[var(--cp-text-primary)]' />
                </div>

                <button type='button' onClick={() => handleDeleteStep(selectedBranch.id, step.id)} className='p-1.5 text-red-600 hover:bg-red-500/10 rounded-lg cursor-pointer self-end lg:self-center' title='Supprimer cette étape'>
                  <Trash2 className='w-3.5 h-3.5' />
                </button>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
};

export default AdminOnboardingRoutingTab;
