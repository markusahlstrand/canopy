import { stopped, watchPage } from './updated';

watchPage();
void (/^\/v2(\/|$)/.test(location.pathname) ? import('./v2/main') : import('./v1')).catch(stopped);
