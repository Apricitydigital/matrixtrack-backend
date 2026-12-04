-- Catalog only: custom admin accounts receive no new grants by default.
INSERT INTO permissions(module,action)
SELECT 'self-attendance-leave-allocation-bulk',a FROM unnest(ARRAY['view','write']) a
WHERE NOT EXISTS(SELECT 1 FROM permissions p WHERE p.module='self-attendance-leave-allocation-bulk' AND p.action=a);
