(function(){
 const key='uc.appearance';const media=matchMedia('(prefers-color-scheme: dark)');
 function get(){try{return localStorage.getItem(key)||'system';}catch{return 'system';}}
 function apply(){const mode=get();document.documentElement.dataset.ucTheme=(mode==='dark'||(mode==='system'&&media.matches))?'dark':'light';}
 window.ucTheme={get,set(mode){if(!['light','dark','system'].includes(mode))return;try{localStorage.setItem(key,mode);}catch{}apply();}};
 apply();media.addEventListener?.('change',apply);window.addEventListener('storage',apply);
})();
