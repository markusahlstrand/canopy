if (/^\/v2(\/|$)/.test(location.pathname)) void import('./v2/main');
else void import('./v1');
