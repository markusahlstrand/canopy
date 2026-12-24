/** Source is imported only inside an opaque-origin iframe, never in the application. */
export function pluginDocument(hosts: string[] = []): string {
  const origins = hosts.filter(host => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)).map(host => `https://${host}`).join(' ');
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob: ${origins}; style-src 'unsafe-inline' ${origins}; img-src data: blob: ${origins}; connect-src ${origins || "'none'"}; font-src data: ${origins}; worker-src blob:; base-uri 'none'; form-action 'none'; webrtc 'block'"><div id="root"></div><script type="module">
  const send=(type,data)=>parent.postMessage({canopyPlugin:true,type,data},'*');
  document.addEventListener('input',event=>{if(!event.composedPath()[0]?.closest?.('[data-canopy-transient]'))send('dirty');},true);
  let started=false;
  addEventListener('message',async event=>{
    if(event.source!==parent)return;
    if(event.data?.type==='canopy:save-result'){document.getElementById('root').inert=false;return;}
    if(event.data?.type!=='render' || started)return;
    started=true;
    try { const module=await import(URL.createObjectURL(new Blob([event.data.source],{type:'text/javascript'})));
      const render=module.default || module.render;
      if(typeof render!=='function')throw Error('Plugin must export a render function');
      await render({container:document.getElementById('root'),file:event.data.file,mark:event.data.mark,dark:event.data.dark,fill:true,emit:(action,data)=>{if(action==='save')document.getElementById('root').inert=true;send('action',{action,data});}});
      send('rendered');
    } catch(error){send('error',String(error?.message || error));}
  });send('ready');</script>`;
}
