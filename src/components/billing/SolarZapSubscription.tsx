import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAuth } from '@/contexts/AuthContext';
import { createBillingPortalSession, createPlanCheckoutSession, useOrgBillingInfo } from '@/hooks/useOrgBilling';
import { useToast } from '@/hooks/use-toast';
import { supabase } from '@/lib/supabase';

const INVITE_STORAGE_KEY = 'solarzap_subscription_invite';

export default function SolarZapSubscription() {
  const { user, orgId, role } = useAuth();
  const { toast } = useToast();
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState(() => localStorage.getItem(INVITE_STORAGE_KEY) || '');
  const { data: billing, refetch: refetchBilling } = useOrgBillingInfo(Boolean(user && orgId));
  useEffect(() => {
    const code = new URLSearchParams(hash.slice(1)).get('convite');
    if (code && /^[a-f0-9]{48}$/.test(code)) {
      localStorage.setItem(INVITE_STORAGE_KEY, code);
      setInvite(code);
    }
  }, [hash]);
  const solarZap = billing?.plan_key === 'solarzap';
  const checkoutReturned = params.get('checkout') === 'success';
  const subscriptionQuery = useQuery({
    queryKey: ['solarzap-subscription', orgId],
    enabled: solarZap && Boolean(orgId),
    queryFn: async () => {
      const { data, error } = await supabase.from('organizations')
        .select('stripe_subscription_id').eq('id', orgId!).single();
      if (error) throw error;
      return Boolean(data.stripe_subscription_id);
    },
    refetchInterval: (query) => checkoutReturned && !query.state.data && solarZap ? 3000 : false,
  });

  const hasSubscription = subscriptionQuery.data === true;
  const renewal = billing?.trial_ends_at;
  const canSubscribe = solarZap && Boolean(invite) && role === 'owner';
  const firstCharge = renewal ? new Date(renewal).toLocaleString('pt-BR', {
    dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Sao_Paulo',
  }) : null;
  const isBillingManager = role === 'owner' || role === 'admin';

  useEffect(() => {
    if (checkoutReturned && hasSubscription) void refetchBilling();
  }, [checkoutReturned, hasSubscription, refetchBilling]);

  useEffect(() => {
    if (checkoutReturned && hasSubscription && billing?.access_state === 'full') {
      navigate('/onboarding', { replace: true });
    }
  }, [billing?.access_state, checkoutReturned, hasSubscription, navigate]);

  const openStripe = async () => {
    setBusy(true);
    try {
      const url = hasSubscription
        ? await createBillingPortalSession(orgId)
        : await createPlanCheckoutSession({ planKey: 'solarzap', orgId, inviteCode: invite });
      window.location.assign(url);
    } catch (error) {
      toast({
        title: 'Não foi possível abrir a Stripe',
        description: error instanceof Error ? error.message : 'Tente novamente.',
        variant: 'destructive',
      });
      void subscriptionQuery.refetch();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>SolarZap · R$ 297 por mês</CardTitle>
        <CardDescription>
          {hasSubscription
            ? firstCharge
              ? `Seu acesso está liberado. A primeira cobrança no cartão está prevista para ${firstCharge} (horário de Brasília).`
              : 'Consulte suas faturas, atualize o cartão ou cancele a renovação no portal da Stripe.'
            : checkoutReturned
              ? 'Aguardando a confirmação da assinatura pela Stripe.'
              : invite
                ? 'Assine com cartão e tenha 30 dias grátis. Depois, R$ 297 por mês. Cancele quando quiser.'
                : 'Para assinar, abra o link de convite enviado pela equipe SolarZap.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-3">
        {!user && (
          <>
            {invite && <Button asChild><Link to="/login?mode=signup&redirect=%2Fbilling">Criar conta</Link></Button>}
            <Button asChild variant="outline"><Link to="/login?redirect=%2Fbilling">Entrar</Link></Button>
          </>
        )}
        {user && subscriptionQuery.isError && (
          <Button variant="outline" onClick={() => void subscriptionQuery.refetch()}>Recarregar assinatura</Button>
        )}
        {user && !subscriptionQuery.isPending && !subscriptionQuery.isError && (
          ((hasSubscription && isBillingManager) || (!hasSubscription && canSubscribe)) && (
            <Button disabled={busy} onClick={() => void openStripe()}>
              {busy ? 'Abrindo…' : hasSubscription ? 'Gerenciar assinatura' : checkoutReturned ? 'Verificar assinatura' : 'Assinar com 30 dias grátis'}
            </Button>
          )
        )}
        {user && billing?.access_state === 'full' && (
          <Button asChild variant="outline"><Link to="/">Entrar no SolarZap</Link></Button>
        )}
      </CardContent>
    </Card>
  );
}
