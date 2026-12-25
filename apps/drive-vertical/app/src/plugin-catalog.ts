import manifest0 from '@canopy/example-plugins/image-viewer/canopy.json?raw';
import source0 from '@canopy/example-plugins/image-viewer/index.js?raw';
import manifest1 from '@canopy/example-plugins/markdown-editor/canopy.json?raw';
import source1 from '@canopy/example-plugins/markdown-editor/index.js?raw';
import manifest2 from '@canopy/example-plugins/code-editor/canopy.json?raw';
import source2 from '@canopy/example-plugins/code-editor/index.js?raw';
import manifest3 from '@canopy/example-plugins/pdf-viewer/canopy.json?raw';
import source3 from '@canopy/example-plugins/pdf-viewer/index.js?raw';
import manifest4 from '@canopy/example-plugins/locked-notes/canopy.json?raw';
import source4 from '@canopy/example-plugins/locked-notes/index.js?raw';
import manifest5 from '@canopy/example-plugins/univer-office/canopy.json?raw';
import source5 from '@canopy/example-plugins/univer-office/index.js?raw';
import manifest6 from '@canopy/example-plugins/eml-viewer/canopy.json?raw';
import source6 from '@canopy/example-plugins/eml-viewer/index.js?raw';
interface CatalogManifest {id:string;name:string;description:string;capabilities:{kind:string;hosts?:string[]}[];contributes?:{viewers?:{match:string[]}[]}}
function entry(manifest: string, source: string, category: 'Viewers' | 'Editors', icon: string, color: string, hosts: string[] = []) {
  const parsed = JSON.parse(manifest) as CatalogManifest;
  if (hosts.length) parsed.capabilities.push({kind:'net:fetch',hosts});
  return {manifest:parsed,source,category,icon,color};
}
export const pluginCatalog = [
  entry(manifest0,source0,'Viewers','image','#3b82f6'),
  entry(manifest1,source1,'Editors','file-text','#8b5cf6',['esm.sh','cdn.jsdelivr.net']),
  entry(manifest2,source2,'Editors','file-code','#10b981',['cdn.jsdelivr.net']),
  entry(manifest3,source3,'Viewers','file-text','#ef4444',['cdn.jsdelivr.net']),
  entry(manifest6,source6,'Viewers','mail','#3b82f6',['cdn.jsdelivr.net']),
  entry(manifest4,source4,'Editors','lock','#3F7A55'),
  entry(manifest5,source5,'Editors','table-2','#0ea5e9',['unpkg.com','cdn.sheetjs.com']),
];
