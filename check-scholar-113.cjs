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
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'sd-review-113-'));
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
    const old=store.getConfig().notesDir, other=path.join(temp,'other');
    store.updateConfig({aiProxyRules:'direct'});
    const server=require('node:http').createServer((req,res)=>{
      res.setHeader('Content-Type','text/html');
      res.end('<textarea id="prompt-textarea" style="width:200px;height:80px"></textarea>');
    });
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const homeUrl='http://127.0.0.1:'+server.address().port+'/app';
    const w=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,sandbox:false,
      preload:path.join(root,'src/main/preload.js'),contextIsolation:true,nodeIntegration:false}});
    let kind='',gate=null,openFeedback=false;
    const pastes=[];
    const clip={writeText(){kind='caption'},writeImage(){kind='image'},readText(){return ''},
      async pasteToWebContents(wc){
        const target=await wc.executeJavaScript("document.activeElement.id");
        pastes.push({kind,url:new URL(wc.getURL()).pathname,target});
        if(kind==='image'&&openFeedback) {
          await wc.executeJavaScript("const feedback=document.createElement('textarea');feedback.id='feedback';document.body.appendChild(feedback);feedback.focus();void 0");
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
    const fileA=(await store.loadOrInitNote(A)).notePath;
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
    const edit=()=>run("if(ed.disabled||ed.readOnly||!q('settings-modal').classList.contains('hidden'))return false; ed.focus();if(document.activeElement!==ed)return false;ed.value+='-EDIT';ed.dispatchEvent(new Event('input'));return true;");

    const flush=()=>run("return await d.flushAllDirtyNoteDrafts()");
    const typeText=text=>run("ed.value="+JSON.stringify(text)+";ed.dispatchEvent(new Event('input'))");
    const current=()=>run("return ed.value");
    const linkCount=value=>(value.match(/!\[.*?\]\(assets\//g)||[]).length;
    await open(B);
    await hold();
    // Simulate a migration destination becoming unusable without stubbing the storage service.
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other,'assets'),'not a directory');
    await switchTo(other,true);
    const waiting=await run("return st.settingsSavePhase");
    await release();
    await until(()=>run("return !st.isSavingSettings"));
    await run("q('btn-cancel-settings').click()");
    const linkBefore=linkCount(read(fileB));
    const inEditor=linkCount(await current());
    const typed=await edit();
    await flush();
    const linkAfter=linkCount(read(fileB));
    rows.push({test:'failed migration retains completed screenshot',pass:store.getConfig().notesDir===old&&linkBefore===1&&inEditor===1&&linkAfter===1&&typed,
      waiting,keptOldDir:store.getConfig().notesDir===old,linkBefore,inEditor,typed,linkAfter});
    const D=makePaper('D');
    await open(D);
    const obstacle=path.join(old,'assets',D.key);
    fs.mkdirSync(path.dirname(obstacle),{recursive:true});
    fs.writeFileSync(obstacle,'not a directory');
    const gem=ai.views.get('gemini').webContents;
    await gem.executeJavaScript("document.getElementById('prompt-textarea').remove()");
    await crop();await run("await window.crop");
    fs.unlinkSync(obstacle);
    const hasRetry=await run("return !q('btn-retry-screenshot-note').classList.contains('hidden')");
    const prior=pastes.length;
    if(hasRetry){await run("q('btn-retry-screenshot-note').click()");await sleep(400)}
    const recovered=linkCount(read(store.resolveNotePath(D)));
    rows.push({test:'local retry when both destinations fail',pass:hasRetry&&recovered===1&&pastes.length===prior,hasRetry,recovered});


    // A second editable element gains focus without changing the conversation URL.
    await open(makePaper('E'));
    const start=pastes.length;
    openFeedback=true;
    await crop();await run('await window.crop');
    openFeedback=false;
    const actions=pastes.slice(start);
    rows.push({test:'caption avoids unrelated focused field',pass:actions.some(x=>x.kind==='image'&&x.target==='prompt-textarea')&&
      !actions.some(x=>x.kind==='caption'&&x.target!=='prompt-textarea'),actions});
    // A pause while typing a Markdown header should not prevent a subsequent valid edit.
    await open(C);
    const original=store.resolveNotePath(C);
    const originalText=read(original);
    const partial=originalText.replace('\n---\n\n#','\n--\n\n#');
    if(partial===originalText)throw Error('Missing note header in fixture');
    await typeText(partial);await sleep(650);
    const incompletePersisted=read(original)===partial;
    const fixed=originalText+'\nREPAIRED';
    await typeText(fixed);await sleep(650);
    const repaired=read(original)===fixed;
    const noteStatus=await run("return q('note-save-status').textContent");
    const freshStore=new StorageService({userDataDir:path.join(temp,'db'),defaultDocumentsDir:temp});
    const reopened=await freshStore.loadOrInitNote(C);
    rows.push({test:'restoring a temporarily incomplete YAML fence',pass:repaired&&reopened.content===fixed,
      incompletePersisted,repaired,noteStatus,reopenedSameFile:original===reopened.notePath});

    // Use the real storage API for file reads and writes. An external editor is simulated by a separate append.
    await open(A);
    fs.appendFileSync(fileA,'\nEXTERNAL-EDIT');
    const typedLocal=await edit();
    await sleep(650);
    const afterExternal=read(fileA);
    const preserved=fs.readdirSync(old).filter(f=>f.endsWith('.md')).some(f=>read(path.join(old,f)).includes('EXTERNAL-EDIT'));
    rows.push({test:'external edit preserved when autosave runs',pass:typedLocal&&preserved,
      diskHasExternal:afterExternal.includes('EXTERNAL-EDIT'),diskHasLocal:afterExternal.includes('-EDIT'),status:await run("return q('note-save-status').textContent")});

    ai.destroy();w.destroy();server.close();
  }
  app.whenReady().then(check).catch(err=>rows.push({error:err.stack||String(err)})).finally(()=>{
    fs.writeFileSync(path.join(temp,'results.json'),JSON.stringify(rows));app.exit(0);
  });
}
