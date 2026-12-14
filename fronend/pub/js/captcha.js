(() => {
    const RUTAS = /^\/api\/(auth\/(login|register)|lost-found(\/[^/]+\/reclamar)?|asesorias|tutors|huecos)$/;
    const original = window.fetch.bind(window);

    const config = original('/api/captcha').then(r => r.json()).catch(() => ({}));

    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    document.head.append(script);

    const pedirToken = siteKey => new Promise((resolve, reject) => {
        if (!window.turnstile) return reject(new Error('No se pudo cargar el captcha. Recarga la página.'));
        const dialog = document.createElement('dialog');
        dialog.className = 'uc-native-dialog';
        dialog.innerHTML = '<div></div><form method="dialog"><button>Cancelar</button></form>';
        dialog.onclose = () => { dialog.remove(); reject(new Error('Verificación cancelada.')); };
        document.body.append(dialog);
        dialog.showModal();
        turnstile.render(dialog.firstChild, {
            sitekey: siteKey,
            callback: token => { resolve(token); dialog.close(); }
        });
    });

    window.fetch = async (url, opts = {}) => {
        if (opts.method === 'POST' && RUTAS.test(url)) {
            const { siteKey } = await config;
            if (siteKey) opts = { ...opts, headers: { ...opts.headers, 'x-captcha': await pedirToken(siteKey) } };
        }
        return original(url, opts);
    };
})();