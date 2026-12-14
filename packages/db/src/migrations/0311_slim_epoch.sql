ALTER TABLE "delivery_workflows" ADD CONSTRAINT "delivery_workflow_extension_signature_ck" CHECK (
      "delivery_workflows"."state" <> 'completed'
      OR NOT (coalesce("delivery_workflows"."config" #> '{template,definition,extensions}', '[]'::jsonb) @> '[{"kind":"check"}]'::jsonb)
      OR coalesce(("delivery_workflows"."acceptance"->>'extensionDigest') = ("delivery_workflows"."config"->>'extensionAcceptanceDigest')
        AND ("delivery_workflows"."acceptance"->>'extensionDigest') ~ '^[0-9a-f]{64}$', false)
    );