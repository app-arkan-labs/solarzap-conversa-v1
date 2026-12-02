ALTER TABLE public.scheduled_agent_jobs
  DROP CONSTRAINT scheduled_agent_jobs_agent_type_check,
  ADD CONSTRAINT scheduled_agent_jobs_agent_type_check
    CHECK (agent_type IN ('post_call', 'follow_up', 'media_retry'));

CREATE UNIQUE INDEX uq_scheduled_agent_jobs_media_anchor
  ON public.scheduled_agent_jobs (org_id, lead_id, (payload->>'interaction_id'))
  WHERE agent_type = 'media_retry';
