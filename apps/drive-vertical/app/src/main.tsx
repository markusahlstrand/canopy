import { current, isV1 } from './address';
import { stopped, watchPage } from './updated';

watchPage();
// Before either version reads the address.
const here = current(location);
if (here !== location.pathname + location.search + location.hash) history.replaceState(history.state, '', here);
void (isV1(location.pathname) ? import('./v1') : import('./v2/main')).catch(stopped);
