import { useState, useEffect, useCallback } from 'react';
import { supabase, supabaseUrl } from '@/lib/supabase';
import { evolutionApi } from '@/lib/evolutionApi';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from 'sonner';
import { useBillingBlocker } from '@/contexts/BillingBlockerContext';
import { buildLimitBlockerForKey, buildSubscriptionIssueBlocker, isUnlimitedBillingBypass } from '@/lib/billingBlocker';
import { DEV_MODE } from '@/config/devMode';
import { isCommercialMode, type CommercialMode } from '../../supabase/functions/_shared/commercialFlowConfig';

export interface UserWhatsAppInstance {
  org_id?: string | null;
  id: string;
  user_id: string;
  instance_name: string;
  display_name: string;
  status: 'disconnected' | 'connecting' | 'connected';
  phone_number?: string | null;
  qr_code?: string | null;
  is_active: boolean;
  connected_at?: string | null;
  created_at: string;
  updated_at: string;
  color?: string; // Added for instance differentiation
  ai_enabled?: boolean | null;
  assistant_identity_name?: string | null;
  commercial_agent_mode?: CommercialMode | null;
  assistant_prompt_override?: string | null;
  assistant_prompt_override_version?: number | null;
  assistant_prompt_updated_at?: string | null;
}

type InstanceConnectionStatus = UserWhatsAppInstance['status'];

type UpdateInstanceAssistantProfileInput = {
  instanceId: string;
  commercialAgentMode?: CommercialMode | null;
  assistantIdentityName?: string | null;
  assistantPromptOverride?: string | null;
  expectedPromptVersion?: number;
};

type UpdateInstanceAssistantProfileResult = {
  ok: boolean;
  conflict?: boolean;
  schemaMissing?: boolean;
  instance?: UserWhatsAppInstance | null;
};

function extractQrCode(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const source = payload as Record<string, unknown>;

  if (typeof source.base64 === 'string' && source.base64.trim().length > 0) {
    return source.base64;
  }

  if (typeof source.code === 'string' && source.code.trim().length > 0) {
    return source.code;
  }

  const qrcode = source.qrcode;
  if (qrcode && typeof qrcode === 'object') {
    const nested = qrcode as Record<string, unknown>;
    if (typeof nested.base64 === 'string' && nested.base64.trim().length > 0) {
      return nested.base64;
    }
    if (typeof nested.code === 'string' && nested.code.trim().length > 0) {
      return nested.code;
    }
  }

  return null;
}

function extractConnectionState(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const source = payload as Record<string, unknown>;

  if (typeof source.state === 'string' && source.state.trim().length > 0) {
    return source.state;
  }

  const instance = source.instance;
  if (instance && typeof instance === 'object') {
    const state = (instance as Record<string, unknown>).state;
    if (typeof state === 'string' && state.trim().length > 0) {
      return state;
    }
  }

  return null;
}

function toInstanceStatus(state: string | null | undefined): InstanceConnectionStatus {
  const normalized = String(state || '').trim().toLowerCase();
  if (normalized === 'open' || normalized === 'connected') return 'connected';
  if (normalized === 'connecting') return 'connecting';
  return 'disconnected';
}

const INSTANCE_SCHEMA_ERRORS = new Set(['PGRST204', '42703']);
const isInstanceSchemaMismatch = (error: any): boolean => {
  const code = typeof error?.code === 'string' ? error.code : '';
  return INSTANCE_SCHEMA_ERRORS.has(code);
};

const normalizePromptVersion = (raw: unknown): number => {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
};

const normalizeNullableText = (raw: unknown): string | null => {
  const value = String(raw ?? '').trim();
  return value.length > 0 ? value : null;
};

const normalizeInstance = (row: any): UserWhatsAppInstance => ({
  ...row,
  assistant_identity_name: normalizeNullableText(row?.assistant_identity_name),
  commercial_agent_mode: isCommercialMode(row?.commercial_agent_mode) ? row.commercial_agent_mode : null,
  assistant_prompt_override: normalizeNullableText(row?.assistant_prompt_override),
  assistant_prompt_override_version: normalizePromptVersion(row?.assistant_prompt_override_version),
  assistant_prompt_updated_at: row?.assistant_prompt_updated_at ? String(row.assistant_prompt_updated_at) : null,
});

const DEV_INSTANCE: UserWhatsAppInstance = {
  id: 'dev-instance-1',
  org_id: '00000000-0000-4000-8000-000000000002',
  user_id: '00000000-0000-4000-8000-000000000001',
  instance_name: 'solarzap-demo',
  display_name: 'WhatsApp Demo',
  status: 'connected',
  phone_number: '+55 11 99999-0001',
  qr_code: null,
  is_active: true,
  connected_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ai_enabled: true,
  assistant_identity_name: 'Consultor Solar',
  assistant_prompt_override: null,
  assistant_prompt_override_version: 0,
  assistant_prompt_updated_at: null,
};

function addInstanceOnce(instances: UserWhatsAppInstance[], instance: UserWhatsAppInstance) {
  return instances.some(existing => existing.id === instance.id) ? instances : [instance, ...instances];
}

async function configureInstanceWebhook(instanceName: string) {
  const webhook = await evolutionApi.setWebhook(instanceName, `${supabaseUrl}/functions/v1/whatsapp-webhook`, [
    'MESSAGES_UPSERT',
    'MESSAGES_UPDATE',
    'CONNECTION_UPDATE',
    'QRCODE_UPDATED',
  ]);
  if (!webhook.success) throw new Error('Falha ao configurar o recebimento de mensagens da instância.');
}

export function useUserWhatsAppInstances() {
  const { user, orgId, role } = useAuth();
  const { billing, openBillingBlocker } = useBillingBlocker();
  const [instances, setInstances] = useState<UserWhatsAppInstance[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const isOrgManager = role === 'owner' || role === 'admin';

  // Fetch instances from Supabase in active organization scope.
  const fetchInstances = useCallback(async () => {
    if (DEV_MODE) {
      setInstances([DEV_INSTANCE]);
      setLoading(false);
      return;
    }
    if (!user || !orgId) {
      setInstances([]);
      setLoading(false);
      return;
    }

    try {
      setLoading(true);
      let query = supabase
        .from('whatsapp_instances')
        .select('*')
        .eq('org_id', orgId)
        .eq('is_active', true)
        .order('created_at', { ascending: false });

      if (!isOrgManager) {
        query = query.eq('user_id', user.id);
      }

      const { data, error } = await query;

      if (error) throw error;

      // IMMEDIATE RENDER: Show what we have in DB
      const dbInstances = (data || []).map((row) => normalizeInstance(row));
      setInstances(dbInstances);
      setLoading(false); // Stop spinner immediately

      // BACKGROUND SYNC: Check status with Evolution API
      // We don't await this for the UI to unblock
      (async () => {
        if (!dbInstances.length) return;

        const updatedInstances = await Promise.all(
          dbInstances.map(async (instance) => {
            try {
              // If already disconnected in DB, maybe we don't need to check? 
              // keeping it simple for now, check everyone
              const response = await evolutionApi.getInstanceStatus(instance.instance_name);

              if (!response.success || !response.data) {
                return instance;
              }

              const newStatus = toInstanceStatus(extractConnectionState(response.data));

              // Only update if changed
              if (newStatus !== instance.status) {

                if (newStatus === 'connected') {
                  // ADDING TOKEN for security
                  const webhookUrl = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/whatsapp-connect`;

                  // Fire and forget webhook update
                  evolutionApi.setWebhook(instance.instance_name, webhookUrl, [
                    'MESSAGES_UPSERT',
                    'MESSAGES_UPDATE',
                    'CONNECTION_UPDATE',
                    'QRCODE_UPDATED'
                  ], {
                    'X-Arkan-Webhook-Token': 'server-managed'
                  }).catch(e => console.error("Webhook update failed in bg", e));
                }

                // Update in database if status changed (background)
                let statusQuery = supabase
                  .from('whatsapp_instances')
                  .update({ status: newStatus, updated_at: new Date().toISOString() })
                  .eq('id', instance.id)
                  .eq('org_id', orgId);

                if (!isOrgManager) {
                  statusQuery = statusQuery.eq('user_id', user.id);
                }

                await statusQuery;

                return { ...instance, status: newStatus };
              }
              return instance;
            } catch (e) {
              console.error(`Error syncing status for ${instance.instance_name}`, e);
              return instance;
            }
          })
        ) as unknown as UserWhatsAppInstance[];

        // Update state with fresh statuses if any changed
        setInstances(prev => {
          // Merge logic: keep current instances but update status from background sync
          // This prevents overwriting if user added/removed instances in the meantime
          return prev.map(prevInst => {
            const refreshed = updatedInstances.find(u => u.id === prevInst.id);
            return refreshed ? refreshed : prevInst;
          });
        });

      })(); // Immediate invocation of async IIFE

    } catch (error) {
      console.error('Error fetching instances:', error);
      toast.error('Erro ao carregar instâncias');
      setLoading(false);
    }
  }, [isOrgManager, orgId, user]);

  // Initial fetch
  useEffect(() => {
    fetchInstances();
  }, [fetchInstances]);

  // Real-time subscription
  useEffect(() => {
    if (DEV_MODE || !user || !orgId) return;

    const channel = supabase
      .channel(`whatsapp-instances-${orgId}-${user.id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'whatsapp_instances',
          filter: `org_id=eq.${orgId}`
        },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const newInstance = normalizeInstance(payload.new);
            if (!isOrgManager && newInstance.user_id !== user.id) return;
            if (newInstance.is_active) {
              setInstances(prev => addInstanceOnce(prev, newInstance));
            }
          } else if (payload.eventType === 'UPDATE') {
            const updated = normalizeInstance(payload.new);
            if (!isOrgManager && updated.user_id !== user.id) return;
            if (updated.is_active) {
              setInstances(prev => prev.map(inst =>
                inst.id === updated.id ? updated : inst
              ));
            } else {
              setInstances(prev => prev.filter(inst => inst.id !== updated.id));
            }
          } else if (payload.eventType === 'DELETE') {
            const deleted = payload.old as { id: string; user_id?: string };
            if (!isOrgManager && deleted.user_id && deleted.user_id !== user.id) return;
            const deletedId = deleted.id;
            setInstances(prev => prev.filter(inst => inst.id !== deletedId));
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [isOrgManager, orgId, user]);

  // Create new instance
  const createInstance = useCallback(async (displayName?: string): Promise<{ qrCode?: string; instance?: UserWhatsAppInstance; blocked?: boolean } | null> => {
    if (!user) {
      toast.error('Você precisa estar logado');
      return null;
    }
    if (!orgId) {
      toast.error('Organização não vinculada ao usuário');
      return null;
    }


    try {
      setCreating(true);

      const { data: limitData, error: limitError } = await supabase.rpc('check_plan_limit', {
        p_org_id: orgId,
        p_limit_key: 'max_whatsapp_instances',
        p_quantity: 1,
      });

      if (limitError) {
        throw new Error(`Falha ao validar limite do plano: ${limitError.message}`);
      }

      const accessState = String(billing?.access_state || '').trim().toLowerCase();
      if (accessState === 'blocked' || accessState === 'read_only') {
        openBillingBlocker(buildSubscriptionIssueBlocker({
          billing,
          source: 'whatsapp_instances',
          kindOverride: accessState === 'read_only' ? 'read_only' : 'subscription_blocked',
        }));
        return { blocked: true };
      }

      const limitRow = Array.isArray(limitData) ? limitData[0] : limitData;
      if (!limitRow?.allowed && !isUnlimitedBillingBypass(billing)) {
        openBillingBlocker(buildLimitBlockerForKey('max_whatsapp_instances', billing, 'whatsapp_instances'));
        return { blocked: true };
      }

      const normalizedDisplayName = displayName?.trim() || 'WhatsApp';
      const sanitizedName = normalizedDisplayName.toLowerCase().replace(/[^a-z0-9]/g, '');
      const timestamp = Date.now().toString().slice(-6); // last 6 digits for brevity but uniqueness
      const instanceName = `solarzap-${sanitizedName}-${timestamp}`;

      // Use evolutionApi
      // Note: evolutionApi.createInstance returns EvolutionApiResponse<CreateInstanceResponse>
      const response = await evolutionApi.createInstance(instanceName);

      if (!response.success || !response.data) {
        throw new Error(response.error || 'Falha ao criar instância na API');
      }

      let qrCode = extractQrCode(response.data);

      // Register ownership before calling the scoped webhook and connect actions.
      const { data: newInstance, error } = await supabase
        .from('whatsapp_instances')
        .insert({
          org_id: orgId,
          user_id: user.id,
          instance_name: instanceName,
          display_name: normalizedDisplayName,
          status: 'connecting',
          qr_code: qrCode,
          is_active: true,
        })
        .select()
        .single();

      if (error) throw error;

      const normalizedNewInstance = normalizeInstance(newInstance);
      setInstances(prev => addInstanceOnce(prev, normalizedNewInstance));

      await configureInstanceWebhook(instanceName);
      if (!qrCode) {
        const connectResponse = await evolutionApi.connectInstance(instanceName);
        if (!connectResponse.success) throw new Error(connectResponse.error || 'Falha ao obter QR Code');
        qrCode = extractQrCode(connectResponse.data);
        if (qrCode) {
          const { error: qrError } = await supabase
            .from('whatsapp_instances')
            .update({ qr_code: qrCode })
            .eq('id', normalizedNewInstance.id)
            .eq('org_id', orgId);
          if (qrError) throw qrError;
          setInstances(prev => prev.map(instance =>
            instance.id === normalizedNewInstance.id ? { ...instance, qr_code: qrCode } : instance
          ));
        }
      }
      if (qrCode) toast.success('Instância criada! Escaneie o QR Code.');
      return { qrCode: qrCode || undefined, instance: normalizedNewInstance };
    } catch (error) {
      console.error('Error creating instance:', error);
      toast.error(error instanceof Error ? error.message : 'Erro ao criar instância');
      return null;
    } finally {
      setCreating(false);
    }
  }, [billing, openBillingBlocker, orgId, user]);

  // Refresh QR Code
  const refreshQrCode = useCallback(async (instanceName: string): Promise<string | null> => {
    try {
      if (!orgId) {
        toast.error('Organização não vinculada ao usuário');
        return null;
      }
      if (!isOrgManager && !user?.id) {
        toast.error('Você precisa estar logado');
        return null;
      }

      setActionLoading(instanceName);
      await configureInstanceWebhook(instanceName);
      // evolutionApi.connectInstance gets the QR code
      const response = await evolutionApi.connectInstance(instanceName);

      if (!response.success || !response.data) {
        throw new Error(response.error || 'Falha ao obter QR Code');
      }

      const qrCode = extractQrCode(response.data);

      if (qrCode) {
        // Update in database
        let refreshQuery = supabase
          .from('whatsapp_instances')
          .update({ qr_code: qrCode, status: 'connecting', updated_at: new Date().toISOString() })
          .eq('instance_name', instanceName)
          .eq('org_id', orgId);

        if (!isOrgManager) {
          refreshQuery = refreshQuery.eq('user_id', user?.id);
        }

        await refreshQuery;
      }

      return qrCode;
    } catch (error) {
      console.error('Error refreshing QR:', error);
      toast.error('Erro ao atualizar QR Code');
      return null;
    } finally {
      setActionLoading(null);
    }
  }, [isOrgManager, orgId, user]);

  // Check instance status
  const checkStatus = useCallback(async (instanceName: string): Promise<InstanceConnectionStatus | null> => {
    try {
      if (!orgId) return null;
      if (!isOrgManager && !user?.id) return null;

      setActionLoading(instanceName);
      const response = await evolutionApi.getInstanceStatus(instanceName);

      // Handle explicitly if instance doesn't exist (404 logic might be inside success:false)
      if (!response.success) {
        // If error suggests instance not found, mark as disconnected
        if (response.error?.includes('404') || response.error?.includes('not found') || response.error?.includes('instance does not exist')) {
          import.meta.env.DEV && console.log(`Instance ${instanceName} not found on server. Marking as disconnected.`);
          let notFoundQuery = supabase
            .from('whatsapp_instances')
            .update({ status: 'disconnected', updated_at: new Date().toISOString() })
            .eq('instance_name', instanceName)
            .eq('org_id', orgId);

          if (!isOrgManager) {
            notFoundQuery = notFoundQuery.eq('user_id', user?.id);
          }

          await notFoundQuery;

          setInstances(prev => prev.map(inst =>
            inst.instance_name === instanceName ? { ...inst, status: 'disconnected' } : inst
          ));
          return 'disconnected';
        }
        throw new Error(response.error || 'Falha ao verificar status');
      }

      if (!response.data) {
        throw new Error('Dados inválidos recebidos da API');
      }

      const newStatus = toInstanceStatus(extractConnectionState(response.data));

      // Update in database
      let statusUpdateQuery = supabase
        .from('whatsapp_instances')
        .update({
          status: newStatus,
          qr_code: newStatus === 'connected' ? null : undefined,
          connected_at: newStatus === 'connected' ? new Date().toISOString() : undefined,
          updated_at: new Date().toISOString()
        })
        .eq('instance_name', instanceName)
        .eq('org_id', orgId);

      if (!isOrgManager) {
        statusUpdateQuery = statusUpdateQuery.eq('user_id', user?.id);
      }

      await statusUpdateQuery;

      // Force Webhook Registration if Connected
      if (newStatus === 'connected') {
        const webhookUrl = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/whatsapp-connect`;
        import.meta.env.DEV && console.log(`Ensuring Webhook is set for ${instanceName}: ${webhookUrl}`);

        await evolutionApi.setWebhook(instanceName, webhookUrl, [
          'MESSAGES_UPSERT',
          'MESSAGES_UPDATE',
          'CONNECTION_UPDATE',
          'QRCODE_UPDATED'
        ], {
          'X-Arkan-Webhook-Token': 'server-managed'
        });
      }

      setInstances(prev => prev.map(inst =>
        inst.instance_name === instanceName ? { ...inst, status: newStatus } : inst
      ));

      // toast.success(`Status da instância: ${newStatus === 'connected' ? 'Conectado' : 'Desconectado'}`);
      return newStatus;
    } catch (error) {
      console.error('Error checking status:', error);
      // If network error, we don't change status to avoid flapping
      // But if it's a 404 from the request method itself (if library throws)
      if (error instanceof Error && (error.message.includes('404') || error.message.includes('not found'))) {
        let disconnectQuery = supabase
          .from('whatsapp_instances')
          .update({ status: 'disconnected', updated_at: new Date().toISOString() })
          .eq('instance_name', instanceName)
          .eq('org_id', orgId);

        if (!isOrgManager) {
          disconnectQuery = disconnectQuery.eq('user_id', user?.id);
        }

        await disconnectQuery;

        setInstances(prev => prev.map(inst =>
          inst.instance_name === instanceName ? { ...inst, status: 'disconnected' } : inst
        ));
        return 'disconnected';
      }
      return null;
    } finally {
      setActionLoading(null);
    }
  }, [isOrgManager, orgId, user]);

  // Delete instance
  const deleteInstance = useCallback(async (instance: UserWhatsAppInstance, force: boolean = false): Promise<boolean> => {
    try {
      if (!orgId) {
        toast.error('Organização não vinculada ao usuário');
        return false;
      }
      if (!isOrgManager && !user?.id) {
        toast.error('Você precisa estar logado');
        return false;
      }
      setActionLoading(instance.id);

      // 1. Logout and Delete from Evolution API
      try {
        await evolutionApi.logoutInstance(instance.instance_name);
        await evolutionApi.deleteInstance(instance.instance_name);
      } catch (e) {
        console.error('Error deleting from API', e);
        if (!force) {
          toast.error('Falha ao deletar na API. Tente novamente ou use "Forçar Exclusão" se disponível.');
          throw e; // Stop execution to prevent desync
        }
        toast.warning('Erro na API ignorado (Forçar Exclusão).');
      }

      // 2. Soft delete from Supabase (set is_active = false)
      let deleteQuery = supabase
        .from('whatsapp_instances')
        .update({ is_active: false, updated_at: new Date().toISOString() })
        .eq('id', instance.id)
        .eq('org_id', orgId);

      if (!isOrgManager) {
        deleteQuery = deleteQuery.eq('user_id', user?.id);
      }

      const { error } = await deleteQuery;

      if (error) throw error;

      setInstances(prev => prev.filter(i => i.id !== instance.id));
      toast.success('Instância removida com sucesso');
      return true;
    } catch (error) {
      console.error('Error deleting instance:', error);
      // toast already handled for specific cases
      return false;
    } finally {
      setActionLoading(null);
    }
  }, [isOrgManager, orgId, user]);

  // Disconnect instance (logout but keep)
  const disconnectInstance = useCallback(async (instanceName: string): Promise<boolean> => {
    try {
      if (!orgId) {
        toast.error('Organização não vinculada ao usuário');
        return false;
      }
      if (!isOrgManager && !user?.id) {
        toast.error('Você precisa estar logado');
        return false;
      }

      setActionLoading(instanceName);

      await evolutionApi.logoutInstance(instanceName);

      let disconnectQuery = supabase
        .from('whatsapp_instances')
        .update({
          status: 'disconnected',
          phone_number: null,
          connected_at: null,
          updated_at: new Date().toISOString()
        })
        .eq('instance_name', instanceName)
        .eq('org_id', orgId);

      if (!isOrgManager) {
        disconnectQuery = disconnectQuery.eq('user_id', user?.id);
      }

      await disconnectQuery;

      toast.success('Instância desconectada');

      setInstances(prev => prev.map(inst =>
        inst.instance_name === instanceName
          ? { ...inst, status: 'disconnected', phone_number: null as any, connected_at: null }
          : inst
      ));

      return true;
    } catch (error) {
      console.error('Error disconnecting:', error);
      toast.error('Erro ao desconectar');
      return false;
    } finally {
      setActionLoading(null);
    }
  }, [isOrgManager, orgId, user]);

  // Rename instance
  const renameInstance = useCallback(async (instanceId: string, newName: string): Promise<boolean> => {
    try {
      if (!orgId) {
        toast.error('Organização não vinculada ao usuário');
        return false;
      }
      if (!isOrgManager && !user?.id) {
        toast.error('Você precisa estar logado');
        return false;
      }
      setActionLoading(instanceId);
      let renameQuery = supabase
        .from('whatsapp_instances')
        .update({ display_name: newName, updated_at: new Date().toISOString() })
        .eq('id', instanceId)
        .eq('org_id', orgId);

      if (!isOrgManager) {
        renameQuery = renameQuery.eq('user_id', user?.id);
      }

      const { error } = await renameQuery;

      if (error) throw error;

      setInstances(prev => prev.map(inst =>
        inst.id === instanceId ? { ...inst, display_name: newName } : inst
      ));
      toast.success('Instância renomeada');
      return true;
    } catch (error) {
      console.error('Error renaming:', error);
      toast.error('Erro ao renomear');
      return false;
    } finally {
      setActionLoading(null);
    }
  }, [isOrgManager, orgId, user]);

  // Simulate connection (for dev/demo)
  const simulateConnection = useCallback(async (instanceId: string): Promise<boolean> => {
    // Mock implementation for dev mode
    try {
      if (!orgId) return false;
      if (!isOrgManager && !user?.id) return false;
      setActionLoading(instanceId);
      await new Promise(resolve => setTimeout(resolve, 2000));

      let simulateQuery = supabase
        .from('whatsapp_instances')
        .update({ status: 'connected', connected_at: new Date().toISOString() })
        .eq('id', instanceId)
        .eq('org_id', orgId);

      if (!isOrgManager) {
        simulateQuery = simulateQuery.eq('user_id', user?.id);
      }

      const { error } = await simulateQuery;

      if (error) throw error;

      setInstances(prev => prev.map(i =>
        i.id === instanceId ? { ...i, status: 'connected' as const } : i
      ));
      return true;
    } catch (e) {
      return false;
    } finally {
      setActionLoading(null);
    }
  }, [isOrgManager, orgId, user]);

  const updateInstanceAssistantProfile = useCallback(
    async (input: UpdateInstanceAssistantProfileInput): Promise<UpdateInstanceAssistantProfileResult> => {
      try {
        if (!orgId) {
          toast.error('Organização não vinculada ao usuário');
          return { ok: false };
        }
        if (!isOrgManager && !user?.id) {
          toast.error('Você precisa estar logado');
          return { ok: false };
        }

        const targetInstance = instances.find((inst) => inst.id === input.instanceId);
        if (!targetInstance) {
          toast.error('Instância não encontrada');
          return { ok: false };
        }

        const payload: Record<string, any> = {
          updated_at: new Date().toISOString(),
        };
        let hasAnyField = false;
        const hasNameField = Object.prototype.hasOwnProperty.call(input, 'assistantIdentityName');
        const hasPromptField = Object.prototype.hasOwnProperty.call(input, 'assistantPromptOverride');
        if (Object.prototype.hasOwnProperty.call(input, 'commercialAgentMode')) {
          payload.commercial_agent_mode = input.commercialAgentMode ?? null;
          hasAnyField = true;
        }

        if (hasNameField) {
          payload.assistant_identity_name = normalizeNullableText(input.assistantIdentityName);
          hasAnyField = true;
        }

        let expectedPromptVersion = 0;
        if (hasPromptField) {
          expectedPromptVersion = Number.isFinite(Number(input.expectedPromptVersion))
            ? Math.max(0, Math.floor(Number(input.expectedPromptVersion)))
            : normalizePromptVersion(targetInstance.assistant_prompt_override_version);
          payload.assistant_prompt_override = normalizeNullableText(input.assistantPromptOverride);
          payload.assistant_prompt_updated_at = new Date().toISOString();
          payload.assistant_prompt_override_version = expectedPromptVersion + 1;
          hasAnyField = true;
        }

        if (!hasAnyField) {
          return { ok: true, instance: targetInstance };
        }

        if (DEV_MODE) {
          const updated = normalizeInstance({ ...targetInstance, ...payload });
          setInstances(prev => prev.map(item => item.id === updated.id ? updated : item));
          return { ok: true, instance: updated };
        }

        setActionLoading(targetInstance.id);

        let query = supabase
          .from('whatsapp_instances')
          .update(payload)
          .eq('id', input.instanceId)
          .eq('org_id', orgId);

        if (!isOrgManager) {
          query = query.eq('user_id', user?.id);
        }
        if (hasPromptField) {
          query = query.eq('assistant_prompt_override_version', expectedPromptVersion);
        }

        const { data, error } = await query.select('*');

        if (error) {
          if (isInstanceSchemaMismatch(error)) {
            toast.error('Campos de personalização por instância ainda não estão disponíveis no banco.');
            return { ok: false, schemaMissing: true };
          }
          throw error;
        }

        const updatedRow = Array.isArray(data) && data.length > 0 ? data[0] : null;
        if (!updatedRow) {
          if (hasPromptField) {
            toast.error('Conflito de edição detectado. Recarregue para obter a versão mais recente.');
            return { ok: false, conflict: true };
          }
          return { ok: false };
        }

        const normalizedUpdated = normalizeInstance(updatedRow);
        setInstances((prev) => prev.map((inst) => (inst.id === normalizedUpdated.id ? normalizedUpdated : inst)));
        return { ok: true, instance: normalizedUpdated };
      } catch (error) {
        console.error('Error updating assistant profile by instance:', error);
        toast.error('Erro ao salvar personalização da instância');
        return { ok: false };
      } finally {
        setActionLoading(null);
      }
    },
    [instances, isOrgManager, orgId, user]
  );

  const connectedCount = instances.filter(i => i.status === 'connected').length;
  const hasConnectedInstance = connectedCount > 0;
  const isDevMode = false; // Hardcoded for now
  const isFallbackMode = false;

  return {
    instances,
    loading,
    creating,
    actionLoading,
    fetchInstances,
    createInstance,
    refreshQrCode,
    checkStatus,
    deleteInstance,
    disconnectInstance,
    renameInstance,
    simulateConnection,
    connectedCount,
    hasConnectedInstance,
    isDevMode,
    isFallbackMode,
    updateInstanceAssistantProfile,
    updateColor: async (instanceId: string, color: string) => {
      try {
        if (!orgId) {
          toast.error('Organização não vinculada ao usuário');
          return false;
        }
        if (!isOrgManager && !user?.id) {
          toast.error('Você precisa estar logado');
          return false;
        }

        let updateColorQuery = supabase
          .from('whatsapp_instances')
          .update({ color, updated_at: new Date().toISOString() })
          .eq('id', instanceId)
          .eq('org_id', orgId);

        if (!isOrgManager) {
          updateColorQuery = updateColorQuery.eq('user_id', user?.id);
        }

        const { error } = await updateColorQuery;

        if (error) throw error;

        setInstances(prev => prev.map(inst =>
          inst.id === instanceId ? { ...inst, color } : inst
        ));
        return true;
      } catch (error) {
        console.error('Error updating color:', error);
        toast.error('Erro ao atualizar cor');
        return false;
      }
    },
    setInstanceAiEnabled: async (instanceName: string, enabled: boolean): Promise<boolean> => {
      try {
        if (DEV_MODE) {
          setInstances(prev => prev.map(inst =>
            inst.instance_name === instanceName ? { ...inst, ai_enabled: enabled } : inst
          ));
          toast.success(enabled ? 'IA ativada' : 'IA desativada');
          return true;
        }
        if (!orgId) {
          toast.error('Organização não vinculada ao usuário');
          return false;
        }

        // Find ID for local update (optimistic)
        const targetInstance = instances.find(i => i.instance_name === instanceName);
        const targetId = targetInstance?.id;

        if (targetId) setActionLoading(targetId);

        let setAiQuery = supabase
          .from('whatsapp_instances')
          .update({ ai_enabled: enabled, updated_at: new Date().toISOString() })
          .eq('instance_name', instanceName)
          .eq('org_id', orgId)
          .select();

        if (!isOrgManager) {
          setAiQuery = setAiQuery.eq('user_id', user?.id);
        }

        const { data, error } = await setAiQuery;

        if (error) throw error;
        if (!data || data.length === 0) {
          console.error('Update returned 0 rows. RLS mismatch?');
          throw new Error('Falha ao atualizar: permissão negada ou instância não encontrada.');
        }

        // Optimistic update
        setInstances(prev => prev.map(inst =>
          inst.instance_name === instanceName ? { ...inst, ai_enabled: enabled } : inst
        ));

        // Invalidate/Refetch to be 100% sure
        await fetchInstances();

        toast.success(enabled ? 'IA ativada' : 'IA desativada');
        return true;
      } catch (error) {
        console.error('Error updating AI enabled:', error);
        toast.error('Erro ao atualizar IA da instância');
        return false;
      } finally {
        setActionLoading(null);
      }
    },
    toggleAllInstances: async (enabled: boolean): Promise<boolean> => {
      try {
        if (DEV_MODE) {
          setInstances(prev => prev.map(inst => ({ ...inst, ai_enabled: enabled })));
          toast.success(enabled ? 'Todas as instâncias ativadas' : 'Todas as instâncias desativadas');
          return true;
        }
        if (!orgId) {
          toast.error('Organização não vinculada ao usuário');
          return false;
        }

        setLoading(true);
        let toggleAllQuery = supabase
          .from('whatsapp_instances')
          .update({ ai_enabled: enabled, updated_at: new Date().toISOString() })
          .eq('org_id', orgId)
          .neq('status', 'disconnected');

        if (!isOrgManager) {
          toggleAllQuery = toggleAllQuery.eq('user_id', user?.id);
        }

        const { error } = await toggleAllQuery;

        if (error) throw error;

        // Optimistic update all
        setInstances(prev => prev.map(inst => ({ ...inst, ai_enabled: enabled })));

        await fetchInstances();
        toast.success(enabled ? 'Todas as instâncias ativadas' : 'Todas as instâncias desativadas');
        return true;
      } catch (error) {
        console.error('Error toggling all instances:', error);
        toast.error('Erro ao atualizar instâncias');
        return false;
      } finally {
        setLoading(false);
      }
    },
    activateAiForAllLeads: async (instanceName: string): Promise<number | null> => {
      try {
        if (DEV_MODE) {
          setInstances(prev => prev.map(inst =>
            inst.instance_name === instanceName ? { ...inst, ai_enabled: true } : inst
          ));
          toast.success('IA reativada para o contato demo');
          return 1;
        }
        if (!orgId) {
          toast.error('Organização não vinculada ao usuário');
          return null;
        }

        setActionLoading(instanceName);

        // 1. Ensure instance itself is enabled
        let enableInstanceAiQuery = supabase
          .from('whatsapp_instances')
          .update({ ai_enabled: true, updated_at: new Date().toISOString() })
          .eq('instance_name', instanceName)
          .eq('org_id', orgId);

        if (!isOrgManager) {
          enableInstanceAiQuery = enableInstanceAiQuery.eq('user_id', user?.id);
        }

        await enableInstanceAiQuery;

        // Optimistic update instance
        setInstances(prev => prev.map(inst =>
          inst.instance_name === instanceName ? { ...inst, ai_enabled: true } : inst
        ));

        // 2) Batch update leads directly linked to the instance
        const { data: directData, error: directError } = await supabase
          .from('leads')
          .update({
            ai_enabled: true,
            ai_paused_reason: null,
            ai_paused_at: null
          })
          .eq('instance_name', instanceName)
          .eq('org_id', orgId)
          .is('lead_stage_data->commercial_flow', null)
          .select('id');

        if (directError) throw directError;

        // 3) Also activate leads that interacted through this instance
        // even when legacy rows still point to a different canonical instance_name.
        const { data: interactions, error: interactionsError } = await supabase
          .from('interacoes')
          .select('lead_id')
          .eq('org_id', orgId)
          .eq('instance_name', instanceName)
          .not('lead_id', 'is', null);

        if (interactionsError) throw interactionsError;

        const mappedLeadIds = Array.from(
          new Set(
            (interactions ?? [])
              .map((row) => Number(row.lead_id))
              .filter((leadId) => Number.isFinite(leadId) && leadId > 0),
          ),
        );

        let mappedData: Array<{ id: number }> = [];
        if (mappedLeadIds.length > 0) {
          const { data, error } = await supabase
            .from('leads')
            .update({
              ai_enabled: true,
              ai_paused_reason: null,
              ai_paused_at: null,
            })
            .eq('org_id', orgId)
            .in('id', mappedLeadIds)
            .is('lead_stage_data->commercial_flow', null)
            .select('id');

          if (error) throw error;
          mappedData = data ?? [];
        }

        const affectedLeadIds = new Set<number>([
          ...(directData ?? []).map((row) => Number(row.id)),
          ...mappedData.map((row) => Number(row.id)),
        ]);

        return affectedLeadIds.size;
      } catch (error) {
        console.error('Error activating all leads:', error);
        throw error;
      } finally {
        setActionLoading(null);
      }
    }
  };
}



