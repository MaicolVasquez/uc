module.exports = async (req, res, next) => {
    if (process.env.CAPTCHA_ENABLED !== 'true') return next();
    try {
        const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            body: new URLSearchParams({
                secret: process.env.TURNSTILE_SECRET_KEY,
                response: req.get('x-captcha') || ''
            })
        });
        if ((await r.json()).success) return next();
        res.status(400).json({ error: 'Captcha no válido. Inténtalo de nuevo.' });
    } catch {
        res.status(503).json({ error: 'No se pudo verificar el captcha.' });
    }
};