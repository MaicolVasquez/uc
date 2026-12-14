-- F02: marcar asesorías como atendidas y medir el tiempo de atención
ALTER TABLE public.asesorias
  ADD COLUMN IF NOT EXISTS creado_en    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS atendida_en  timestamptz,
  ADD COLUMN IF NOT EXISTS atendida_por uuid REFERENCES public.perfiles(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS asesorias_atencion_idx ON public.asesorias (estado, atendida_en);