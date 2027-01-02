/* v8.8 theme boot — runs synchronously in <head> on EVERY page so the
   saved sidebar/theme is applied before first paint (no flash of the
   old theme, including login and print/report screens). Only harmless
   UI prefs are read from localStorage. */
(function(){try{
  var st=localStorage.getItem('lc_sidebar_style');
  var valid=['glassy-light','glassy-dark','emerald','workspace','midnight','teal-glass','sunset','mono','royal','ocean','forest','dark','glass','solid','light','custom'];
  if(valid.indexOf(st)<0) st=null;
  if(!st){try{var s=JSON.parse(localStorage.getItem('labcore_settings_v1')||'null');if(s&&valid.indexOf(s.sidebarStyle)>=0)st=s.sidebarStyle;}catch(e){}}
  document.documentElement.setAttribute('data-sidebar',st||'dark');
  var t=localStorage.getItem('labcore_theme'); if(t) document.documentElement.setAttribute('data-theme',t);
}catch(e){document.documentElement.setAttribute('data-sidebar','dark');}})();
