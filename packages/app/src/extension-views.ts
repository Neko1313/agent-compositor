import type {UiTextView} from '@agent-compositor/events';
export function extensionView(action:string,result:any):UiTextView{
 const data=result.output??result.data;
 const recovery=[{text:'Back to plugins',action:'navigate:extensions'},{text:'Browse marketplace',action:'navigate:marketplace'}];
 if(!result.ok)return{lines:[{text:String(result.error??'Operation failed'),tone:'danger'},...recovery]};
 const navigation=[{text:'Installed and local plugins',action:'navigate:extensions'},{text:'Browse marketplace',action:'navigate:marketplace'},{text:'Check for updates',action:'updates'}];
 const maintenance=[{text:'Apply plugin changes',action:'navigate:reload'},{text:'Arrange plugin windows',action:'navigate:placement'}];
 if(action==='list'){
  const plugins = data.available.filter((plugin:any)=>!plugin.bundled);
  plugins.sort((a:any,b:any)=>Number(Boolean(b.activeVersion))-Number(Boolean(a.activeVersion))||a.name.localeCompare(b.name));
  const installed = plugins.filter((plugin:any)=>Object.hasOwn(data.installed,plugin.name));
  const local = plugins.filter((plugin:any)=>!Object.hasOwn(data.installed,plugin.name));
  const row = (plugin:any) => {
   const status = plugin.activeVersion
    ? !plugin.enabled ? 'disable pending' : plugin.activeVersion!==plugin.version ? `active v${plugin.activeVersion} · update pending` : 'active'
    : plugin.loadError ? 'load failed' : plugin.enabled ? 'awaiting load' : 'off';
   return {text:`${plugin.name}  v${plugin.version} · ${status} · ${plugin.scope==='user'?'User':'Project'}`,action:`manage:${plugin.name}:${plugin.scope}`,...(plugin.loadError?{tone:'danger' as const}:{})};
  };
  return {lines:[
   ...navigation.slice(1),
   {text:`${plugins.filter((plugin:any)=>plugin.activeVersion).length} active · ${Object.keys(data.installed).length} installed`,bold:true},
   ...(data.unavailable?.length?[{text:`Selected source unavailable: ${data.unavailable.join(', ')}`,tone:'danger' as const}]:[]),
   ...installed.map(row),
   ...(local.length?[{text:'Local plugins',bold:true},...local.map(row)]:[]),
   ...maintenance,
  ]};
 }
 if(action==='check-updates'){
  const updates = [...data.updates].sort((a,b)=>Number(Boolean(b.updateAvailable))-Number(Boolean(a.updateAvailable)));
  return {lines:[...navigation.slice(0,2),{text:'Plugin updates',bold:true},
   ...(updates.length?[]:[{text:'No installed plugins to check.',tone:'muted' as const}]),
   ...updates.map(entry=>{
    const scope = entry.scope==='user'?'All my projects':'This project';
    if(entry.error) return {text:`${entry.name} · ${scope} · ${entry.error}`,tone:'danger' as const};
    if(entry.updateAvailable) return {text:`Update ${entry.name} to v${entry.availableVersion} · ${scope}`,action:`update-installed:${entry.scope}:${entry.name}`};
    return {text:`${entry.name} v${entry.installedVersion??'unlocked'} · ${scope} · ${entry.availableVersion?'up to date':'catalog version unavailable'}`,tone:'muted' as const};
   }),
  ]};
 }
 if(data.queued)return{lines:[...navigation,{text:`${action} ${data.name} queued`,bold:true},{text:'This change will apply when running work finishes.',tone:'muted'}]};
 if(data.unchanged)return{lines:[{text:`${data.name} is already at v${data.version} · ${data.scope}`,bold:true},...navigation]};
 const name=data.changed??data.name??data.removed??'',scope=data.scope??'project';
 return{lines:[
  {text:action==='install'?`Installed ${name} v${data.version} · ${scope}`:`${action==='enable'?'Enabled':action==='disable'?'Disabled':action==='rollback'?'Rolled back':action==='remove'?'Removed':'Updated'} ${name}${data.version?' v'+data.version:''} · ${scope}`,bold:true},
  ...(action==='install'?[{text:`Enable ${name}`,action:`enable-installed:${scope}:${name}`},{text:'Manage installed plugin',action:'manage:'+name},{text:'Installed and inactive in this scope.',tone:'muted' as const}]:[]),
  ...(action==='enable'&&data.enabled===false?[{text:'Effective state: off. A project decision or capability selection takes precedence.',tone:'warning' as const}]:[]),
  ...(action==='disable'&&data.enabled===true?[{text:'Effective state: enabled by the project decision. Disable it in project scope to turn it off here.',tone:'warning' as const}]:[]),
  ...navigation,
  ...maintenance,
  ...(action!=='install'?[{text:'Changes apply when running work finishes.',tone:'muted' as const}]:[]),
 ]};
}
export function marketplaceView(result:any):UiTextView{
 const data=result.output??result.data;
 if(!result.ok)return{lines:[{text:String(result.error??'Marketplace operation failed'),tone:'danger'}]};
 if(Array.isArray(data))return{lines:[{text:'Installed plugins',action:'navigate:extensions'},{text:'Add marketplace',action:'add'},{text:'Plugin marketplaces',bold:true},...data.flatMap((row:any)=>[{text:`${row.name} · ${row.builtin?'bundled':row.scope} · ${row.plugins.length} plugins`,action:'catalog:'+row.name},{text:`Refresh ${row.name}`,action:'refresh:'+row.name},...(!row.builtin?[{text:`Remove ${row.name}`,action:'remove:'+row.name}]:[])]),{text:'Choose a marketplace to browse plugins.',tone:'muted'}]};
 return{lines:[{text:'All marketplaces',action:'navigate:marketplace'},{text:data.removed?`Removed marketplace ${data.removed}`:`Refreshed ${data.name} · ${data.plugins?.length??0} plugins`,bold:true},{text:'Installed plugin versions and activation choices are unchanged.',tone:'muted'}]};
}

export function pendingManagementView(action:string,name?:unknown):UiTextView{
 const verb:Record<string,string>={install:'Installing',update:'Updating',rollback:'Rolling back',remove:'Removing',enable:'Enabling',disable:'Disabling',add:'Registering'};
 return{lines:[{text:`${verb[action]??'Loading'} ${name??'plugins'}…`,bold:true},{text:'You can keep using other windows while this finishes.',tone:'muted'}]};
}
