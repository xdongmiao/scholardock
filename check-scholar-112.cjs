// Run with Node from the project root, or supply the ScholarDock source directory as argv[2].
// All files, browser sessions and clipboard operations are isolated.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
if (!process.versions.electron) {
  const root = path.resolve(process.argv[2] || '.');
  const electron = require(path.join(root,'node_modules','electron'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'sd-review-112-'));
  try {
    const r = spawnSync(electron,[__filename,temp],{cwd:root,encoding:'utf8',timeout:40000,
      windowsHide:true,env:{...process.env,SCHOLARDOCK_SKIP_AUTO_BOOT:'1'}});
    const file = path.join(temp,'results.json');
    if (!fs.existsSync(file)) throw r.error || Error(r.stderr || 'Electron did not return a result');
    const rows = JSON.parse(fs.readFileSync(file,'utf8'));
    console.log(JSON.stringify(rows,null,2));
    process.exitCode = rows.some(r=>r.error) ? 2 : rows.every(r=>r.pass) ? 0 : 1;
  } finally {
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
} else {
  const root = process.cwd(), temp = process.argv[2], rows = [];
  const {app,BrowserWindow} = require('electron');
  app.setPath('userData',temp);
  app.setPath('sessionData',temp);
  const {StorageService} = require(path.join(root,'src/main/storage-service'));
  const {registerIpcHandlers} = require(path.join(root,'src/main/main'));
  const {AiWebViewManager,getPdfDragIcon} = require(path.join(root,'src/main/ai-bridge'));
  const read = file => fs.readFileSync(file,'utf8');
  async function until(fn) {
    for(let i=0;i<200;i++){ if(await fn()) return; await sleep(20); }
    throw Error('Condition timed out: '+fn);
  }
  async function check() {
    const store = new StorageService({userDataDir:path.join(temp,'db'),defaultDocumentsDir:temp,
      defaultZoteroInfo:{dataDir:path.join(temp,'no-zotero')}});
    const old=store.getConfig().notesDir, other=path.join(temp,'other'), third=path.join(temp,'third');
    store.updateConfig({aiProxyRules:'direct'});
    const p = {source:'zotero',id:'zotero:3:LONGKEY1',key:'LONGKEY1',libraryID:3,title:'Paper'};
    const foreign=path.join(old,'Paper_LONGKEY1.md');
    const initial='---\npaper_id: "zotero:1:OTHERKEY"\nauthors: "'+'Author, '.repeat(200)+'"\n---\nOriginal';
    fs.writeFileSync(foreign,initial);
    store.updateBinding('zotero:LONGKEY1',{noteFile:path.basename(foreign)});
    store.migrateLegacyZoteroBindings([p]);
    const opened=await store.loadOrInitNote(p);
    let rejected=false;
    try { await store.appendToNote(p,'New excerpt',{expectedNotePath:opened.notePath,expectedNotesDir:old}); }
    catch { rejected=true; }
    rows.push({test:'long metadata with conflicting paper_id',pass:read(foreign)===initial,
      opened:path.basename(opened.notePath),rejected});

    const server=require('node:http').createServer((req,res)=>{
      res.setHeader('Content-Type','text/html');
      res.end('<textarea id="prompt-textarea" style="width:200px;height:80px"></textarea>');
    });
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const homeUrl='http://127.0.0.1:'+server.address().port+'/app';
    const w=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,sandbox:false,
      preload:path.join(root,'src/main/preload.js'),contextIsolation:true,nodeIntegration:false}});
    let changeThread=false,kind='',gate=null;
    const pastes=[];
    const clip={writeText(){kind='caption'},writeImage(){kind='image'},readText(){return ''},
      async pasteToWebContents(wc){
        pastes.push({kind,url:new URL(wc.getURL()).pathname});
        if(changeThread && kind==='image') {
          await wc.executeJavaScript("history.pushState({},'', '/app/threadB')");
        }
      }};
    const ai=new AiWebViewManager({mainWindow:w,storage:store,providers:{gemini:{id:'gemini',name:'Local',homeUrl}},
      partitionName:'review-offline',clipboardAdapter:clip,
      onStateChange:s=>w.webContents.send('ai:state-changed',s)});
    registerIpcHandlers({getStorage:()=>store,getAiManager:()=>ai,getMainWindow:()=>w,clipboardAdapter:clip,
      onBeforeScreenshotNoteSave:async()=>{if(gate){gate.entered=true;await gate.promise;}}});
    await w.loadFile(path.join(root,'src/renderer/index.html'));
    ai.init();
    const run=s=>w.webContents.executeJavaScript("(async()=>{const d=window.__scholarDockDebug,st=d.getState(),q=id=>document.getElementById(id),ed=q('note-editor');"+s+"})()");
    await until(()=>w.webContents.executeJavaScript('!!window.__scholarDockReady'));
    const makePaper=key=>({source:'local',id:'local:'+key,key,title:'Paper '+key});
    const A=makePaper('A'),B=makePaper('B'),C=makePaper('C');
    const fileA=(await store.saveNote(A,'A-base')).notePath;
    const fileB=(await store.saveNote(B,'B-base')).notePath;
    const open=async p=>{
      await run('await d.selectAndOpenPaper('+JSON.stringify(p)+')');
      await ai._waitForViewReady('gemini',5000);
    };
    const crop=(page=1)=>run('window.crop=d.dispatchScreenshotForPaper({originPaper:{...st.activePaper},originOpenSeq:st.paperOpenSeq,pageNum:'+page+',dataUrl:'+JSON.stringify(getPdfDragIcon().toDataURL())+',alsoSaveToNote:true})');
    const hold=async()=>{
      gate={};gate.promise=new Promise(ok=>gate.resume=ok);
      await crop();
      await until(()=>gate.entered);
    };
    const release=async()=>{gate.resume();gate=null;await run('await window.crop')};
    const switchTo=async(dir,migrate)=>{
      await run("q('btn-open-settings').click();q('cfg-notes-dir').value="+JSON.stringify(dir)+";q('cfg-migrate-notes').checked="+migrate+";q('btn-save-settings').click()");
      await sleep(110);
    };
    const waitDir=dir=>until(async()=>store.getConfig().notesDir===dir &&
      await run("return !st.isSwitchingNotesDir && q('settings-modal').classList.contains('hidden')"));
    const edit=()=>run("if(ed.disabled||ed.readOnly||!q('settings-modal').classList.contains('hidden'))return false; ed.focus();if(document.activeElement!==ed)return false;ed.value+='-EDIT';ed.dispatchEvent(new Event('input'));return true;");
    await open(C);
    const gem=ai.views.get('gemini').webContents;
    await gem.executeJavaScript("history.pushState({},'', '/app/threadA')");
    await until(()=>store.getBinding(C.id).sessions.gemini?.endsWith('/app/threadA'));
    changeThread=true;await crop();await run('await window.crop');changeThread=false;
    rows.push({test:'caption stays out of another thread',pass:pastes.some(x=>x.kind==='image') &&
      !pastes.some(x=>x.kind==='caption' && x.url==='/app/threadB'),pastes:[...pastes]});

    const D=makePaper('D');
    await open(D);
    const obstacle=path.join(old,'assets',D.key);
    fs.mkdirSync(path.dirname(obstacle),{recursive:true});
    fs.writeFileSync(obstacle,'not a directory');
    for(const n of [1,2]){await crop(n);await run('await window.crop');}
    fs.unlinkSync(obstacle);
    const priorPastes=pastes.length;
    for(let i=0;i<2;i++){
      await run("const b=q('btn-retry-screenshot-note');if(!b.classList.contains('hidden'))b.click()");
      await sleep(220);
    }
    const md=read(store.resolveNotePath(D));
    const links=[...md.matchAll(/assets\/[^)]+\/p(\d+)_/g)].map(m=>Number(m[1])).sort();
    rows.push({test:'two failed screenshots recover exactly once',pass:links.join(',')==='1,2'&&
      pastes.length===priorPastes,pagesRecovered:links,extraPastes:pastes.length-priorPastes});
    await open(A);await hold();
    await switchTo(other,false);
    const leftBeforeRelease=store.getConfig().notesDir===other && await run("return !st.isSwitchingNotesDir");
    if(leftBeforeRelease) {
      await waitDir(other);await switchTo(old,false);
    }
    await release();
    if(!leftBeforeRelease) {
      await waitDir(other);await switchTo(old,false);
    }
    await waitDir(old);
    const before=read(fileA).includes('assets/');
    const visible=await run("return ed.value.includes('assets/')");
    await edit();await run('await d.flushAllDirtyNoteDrafts()');
    const after=read(fileA).includes('assets/');
    rows.push({test:'directory round trip with pending screenshot',pass:before&&visible&&after,
      linkOnDiskBeforeEdit:before,linkInEditor:visible,linkOnDiskAfterEdit:after});

    await hold();await open(B);await switchTo(third,true);
    await run("q('btn-cancel-settings').click()");
    const cancelled=await run("return q('settings-modal').classList.contains('hidden') && !st.isSwitchingNotesDir");
    const typed=await edit();
    await release();await sleep(750);await run('await d.flushAllDirtyNoteDrafts()');
    const migrated=store.getConfig().notesDir===third;
    const copy=path.join(third,path.basename(fileB));
    rows.push({test:'cancel while migration waits',pass:(!cancelled||!migrated)&&(!typed||read(fileB).includes('-EDIT')),
      cancelled,typed,migrated,old:read(fileB),copy:fs.existsSync(copy)?read(copy):null});
    ai.destroy();w.destroy();server.close();
  }
  app.whenReady().then(check).catch(err=>rows.push({error:err.stack||String(err)})).finally(()=>{
    fs.writeFileSync(path.join(temp,'results.json'),JSON.stringify(rows));app.exit(0);
  });
}
