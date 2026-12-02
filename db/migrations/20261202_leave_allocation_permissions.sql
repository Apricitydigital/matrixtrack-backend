-- Catalog only: custom users receive no new grants by default.
INSERT INTO permissions(module,action)
SELECT 'self-attendance-leave-allocation',a FROM unnest(ARRAY['view','write']) a
WHERE NOT EXISTS(SELECT 1 FROM permissions p WHERE p.module='self-attendance-leave-allocation' AND p.action=a);
