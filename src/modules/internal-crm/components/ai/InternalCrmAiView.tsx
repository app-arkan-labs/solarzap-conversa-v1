import { FloatingSave } from "@/components/ui/floating-save";
import { useEffect, useRef, useState } from 'react';
import { Bot, Loader2, PlayCircle, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/hooks/use-toast';
import { TokenBadge, formatDateTime } from '@/modules/internal-crm/components/InternalCrmUi';
import { InternalCrmAiJobsList } from '@/modules/internal-crm/components/ai/InternalCrmAiJobsList';
import { InternalCrmAiStageConfig } from '@/modules/internal-crm/components/ai/InternalCrmAiStageConfig';
import { useInternalCrmAiModule } from '@/modules/internal-crm/hooks/useInternalCrmAi';
import type { InternalCrmAiSettings } from '@/modules/internal-crm/types';

type StageConfig = InternalCrmAiSettings['stage_configs'][number];

export function InternalCrmAiView() {
  const { toast } = useToast();
  const aiModule = useInternalCrmAiModule();

  const settings = aiModule.aiQuery.data?.settings;
  const stages = aiModule.stagesQuery.data?.stages || [];
  const clients = aiModule.clientsQuery.data?.clients || [];

  const [draft, setDraft] = useState({
    is_enabled: false,
    qualification_enabled: false,
    follow_up_enabled: false,
    broadcast_assistant_enabled: false,
    onboarding_assistant_enabled: false,
    model: '',
    timezone: 'America/Sao_Paulo',
    default_prompt: '',
  });
  const [stageConfigs, setStageConfigs] = useState<StageConfig[]>([]);
  const saved = useRef(JSON.stringify([draft, stageConfigs]));
  const dirty = saved.current !== JSON.stringify([draft, stageConfigs]);

  useEffect(() => {
    if (!settings) return;

    const loaded = {
      is_enabled: settings.is_enabled,
      qualification_enabled: settings.qualification_enabled,
      follow_up_enabled: settings.follow_up_enabled,
      broadcast_assistant_enabled: settings.broadcast_assistant_enabled,
      onboarding_assistant_enabled: settings.onboarding_assistant_enabled,
      model: settings.model || '',
      timezone: settings.timezone || 'America/Sao_Paulo',
      default_prompt: settings.default_prompt || '',
    };
    const loadedStages = settings.stage_configs || [];
    saved.current = JSON.stringify([loaded, loadedStages]);
    setDraft(loaded);
    setStageConfigs(loadedStages);
  }, [settings]);

  async function handleSaveSettings() {
    try {
      await aiModule.upsertAiSettingsMutation.mutateAsync({
        action: 'upsert_ai_settings',
        ...draft,
        stage_configs: stageConfigs.map((config) => ({
          stage_code: config.stage_code,
          is_enabled: config.is_enabled,
          system_prompt: config.system_prompt,
          prompt_version: config.prompt_version,
        })),
      });

      toast({ title: 'Configuração salva', description: 'As regras de IA foram atualizadas.' });
    } catch {
      toast({
        title: 'Falha ao salvar IA',
        description: 'Não foi possível persistir as configurações.',
        variant: 'destructive',
      });
    }
  }

  async function handleEnqueueJob(payload: {
    job_type: string;
    client_id: string | null;
    scheduled_at: string;
    payload: Record<string, unknown>;
  }) {
    try {
      await aiModule.enqueueAgentJobMutation.mutateAsync({
        action: 'enqueue_agent_job',
        ...payload,
      });

      toast({ title: 'Job enfileirado', description: 'O job foi enviado para processamento interno.' });
    } catch {
      toast({
        title: 'Falha ao enfileirar job',
        description: 'Não foi possível criar o job no momento.',
        variant: 'destructive',
      });
    }
  }

  async function handleRunJobsNow() {
    try {
      const result = await aiModule.runAgentJobsMutation.mutateAsync({
        action: 'run_agent_jobs',
        limit: 20,
      });

      toast({
        title: 'Jobs processados',
        description: `${result.processed_count} concluído(s), ${result.failed_count} com falha.`,
      });
    } catch {
      toast({
        title: 'Falha ao processar fila',
        description: 'Não foi possível executar os jobs de IA agora.',
        variant: 'destructive',
      });
    }
  }

  return (
    <div className="space-y-6">
      <div className="grid gap-6 xl:grid-cols-[0.9fr_1.1fr]">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Configuração global</CardTitle>
          </CardHeader>
          <CardContent className="space-y-5">
            {[
              ['IA geral', 'is_enabled'],
              ['Qualificação', 'qualification_enabled'],
              ['Follow-up', 'follow_up_enabled'],
              ['Assistente de disparos', 'broadcast_assistant_enabled'],
              ['Assistente de onboarding', 'onboarding_assistant_enabled'],
            ].map(([label, key]) => (
              <div key={key} className="flex items-center justify-between gap-3 rounded-xl border border-border/70 p-3">
                <div>
                  <p className="font-medium">{label}</p>
                  <p className="text-xs text-muted-foreground">Habilita automação para este fluxo comercial.</p>
                </div>
                <Switch
                  checked={Boolean(draft[key as keyof typeof draft])}
                  onCheckedChange={(checked) => setDraft((current) => ({ ...current, [key]: checked }))}
                />
              </div>
            ))}

            <div className="space-y-2">
              <Label>Modelo</Label>
              <Input
                value={draft.model}
                onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
                placeholder="gpt-5-mini"
              />
            </div>

            <div className="space-y-2">
              <Label>Timezone</Label>
              <Input
                value={draft.timezone}
                onChange={(event) => setDraft((current) => ({ ...current, timezone: event.target.value }))}
              />
            </div>

            <div className="space-y-2">
              <Label>Prompt padrão</Label>
              <Textarea
                rows={6}
                value={draft.default_prompt}
                onChange={(event) => setDraft((current) => ({ ...current, default_prompt: event.target.value }))}
                placeholder="Comporte-se como SDR interno..."
              />
            </div>

            <FloatingSave dirty={dirty} saving={aiModule.upsertAiSettingsMutation.isPending} onSave={handleSaveSettings} />

            <Button
              variant="outline"
              onClick={() => void handleRunJobsNow()}
              disabled={aiModule.runAgentJobsMutation.isPending}
            >
              {aiModule.runAgentJobsMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <PlayCircle className="mr-2 h-4 w-4" />}
              Processar jobs agora
            </Button>
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Prompts por etapa</CardTitle>
            </CardHeader>
            <CardContent>
              <InternalCrmAiStageConfig
                stageConfigs={stageConfigs}
                stages={stages}
                onChange={setStageConfigs}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Fila de jobs</CardTitle>
            </CardHeader>
            <CardContent>
              <InternalCrmAiJobsList
                pendingJobs={settings?.pending_jobs || []}
                clients={clients}
                isPending={aiModule.enqueueAgentJobMutation.isPending}
                onEnqueue={handleEnqueueJob}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Últimas ações da IA</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {(aiModule.aiActionLogsQuery.data?.logs || []).length === 0 ? (
                <p className="text-sm text-muted-foreground">Sem registros recentes de processamento.</p>
              ) : (
                (aiModule.aiActionLogsQuery.data?.logs || []).map((log) => (
                  <div key={log.id} className="rounded-xl border border-border/70 p-3 text-sm">
                    <div className="flex items-center justify-between gap-3">
                      <p className="font-medium">{log.action_type}</p>
                      <TokenBadge token={log.status} />
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {log.client_company_name || 'Sem cliente vinculado'} - {formatDateTime(log.created_at)}
                    </p>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
