Primera ejecución:
ALTER TYPE rol_usuario ADD VALUE IF NOT EXISTS 'moderador';

Segunda ejecución (cambia el correo):
ALTER TABLE public.objetos_perdidos
ADD COLUMN IF NOT EXISTS moderador_id uuid REFERENCES public.perfiles(id) ON DELETE SET NULL;

UPDATE public.perfiles SET rol = 'moderador'
WHERE id = (SELECT id FROM auth.users WHERE email = 'moderador01@unsa.edu.pe');