import { current } from './address';
import { stopped, watchPage } from './updated';

watchPage();
// Before anything reads the address.
const here = current(location);
if (here !== location.pathname + location.search + location.hash) history.replaceState(history.state, '', here);
void import('./v2/main').catch(stopped);
