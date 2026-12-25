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
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'sd-review-114-'));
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
  const {AiWebViewManager} = require(path.join(root,'src/main/ai-bridge'));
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
    let kind='';
    const pastes=[];
    const clip={writeFileDrop(){kind='file';return {method:'mock'}},writeText(){kind='text'},writeImage(){kind='image'},readText(){return 'LOCAL_CAPTURE_B'},
      async pasteToWebContents(wc){
        const target=await wc.executeJavaScript("document.activeElement.id");
        pastes.push({kind,url:new URL(wc.getURL()).pathname,target});
      }};
    const ai=new AiWebViewManager({mainWindow:w,storage:store,providers:{gemini:{id:'gemini',name:'Local',homeUrl}},
      partitionName:'review-offline',clipboardAdapter:clip,
      onStateChange:s=>w.webContents.send('ai:state-changed',s)});
    let revealed='';
    registerIpcHandlers({getStorage:()=>store,getAiManager:()=>ai,getMainWindow:()=>w,clipboardAdapter:clip,
      shellAdapter:{showItemInFolder(file){revealed=file}}});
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

    const add=async marker=>{
      await run("if(ed.disabled)throw Error('editor disabled');ed.value+='\\n'+"+JSON.stringify(marker)+";ed.dispatchEvent(new Event('input'));await d.flushAllDirtyNoteDrafts()");
    };
    const docs=()=>fs.readdirSync(old).filter(n=>n.endsWith('.md')).map(n=>path.join(old,n));
    const present=s=>docs().some(f=>read(f).includes(s));
    const onScreen=()=>run("return {text:ed.value,status:q('note-save-status').textContent,path:st.notePath,label:q('note-file-label').title}");
    // Trigger a conflict, then open the actual copy as a second editor would.
    await open(A);
    fs.appendFileSync(fileA,'\nREMOTE_MAIN_A');
    await add('LOCAL_FIRST_A');
    const copy=docs().find(f=>f!==fileA&&read(f).includes('LOCAL_FIRST_A'));
    const preservedFirst=read(fileA).includes('REMOTE_MAIN_A')&&present('LOCAL_FIRST_A');
    rows.push({test:'initial conflict preserves both versions',pass:preservedFirst});
    if (copy) {
      fs.appendFileSync(copy,'\nREMOTE_COPY_A');
      await add('LOCAL_SECOND_A');
      const both=read(fileA).includes('REMOTE_MAIN_A')&&present('REMOTE_COPY_A')&&present('LOCAL_SECOND_A');
      rows.push({test:'a second editor modifies the conflict copy',pass:both,
        originalSafe:read(fileA).includes('REMOTE_MAIN_A'),externalCopyEdit:present('REMOTE_COPY_A'),secondLocalEdit:present('LOCAL_SECOND_A')});
    } else rows.push({test:'a second editor modifies the conflict copy',error:'No separate copy found; inspect conflict handling'});
    // Exercise a real read/write interleaving, only on temporary Markdown files.
    // Delay returning the already-read bytes to the caller until another write has completed.
    const race=async (file,remote,local,operation,description)=>{
      const fsp=require('node:fs/promises'),readFile=fsp.readFile;
      let interleaved=false;
      fsp.readFile=async function(f,...args){
        const data=await readFile.call(this,f,...args);
        if(!interleaved && f===file){
          interleaved=true;
          fs.appendFileSync(file,'\n'+remote);
        }
        return data;
      };
      try {
        await operation();
        await sleep(200);
        await until(()=>run("return st.pendingNoteMutations.size===0"));
      } finally {fsp.readFile=readFile}
      const externalEdit=present(remote),localEdit=present(local);
      rows.push({test:description,pass:interleaved&&externalEdit&&localEdit,interleaved,externalEdit,localEdit});
    };
    await open(B);
    await race(fileB,'REMOTE_WHILE_APPENDING_B','LOCAL_CAPTURE_B',
      ()=>run("q('btn-capture-ai-reply').click()"),'concurrent change during append');
    const E=makePaper('E');
    await open(E);
    await race(store.resolveNotePath(E),'REMOTE_WHILE_SAVING_E','LOCAL_EDIT_E',
      ()=>add('LOCAL_EDIT_E'),'concurrent change during save');

    // A local page moves focus shortly after the app focuses the message box.
    await open(C);
    const gem=ai.views.get('gemini').webContents;
    await gem.executeJavaScript("(()=>{const q=document.querySelector('#prompt-textarea'),fb=document.createElement('textarea');fb.id='feedback';document.body.appendChild(fb);fb.focus();q.addEventListener('focus',()=>queueMicrotask(()=>fb.focus()),{once:true});})()");
    const sample=path.join(temp,'empty.pdf');
    fs.writeFileSync(sample,'%PDF-1.4\n%%EOF');
    let stopped=false;
    try {
      await run("await window.scholarDock.sendFullPdfToAi({paperId:st.activePaper.id,pdfPath:"+JSON.stringify(sample)+",expectedProvider:'gemini'})");
    } catch {stopped=true;}
    const fileTarget=pastes.find(p=>p.kind==='file')?.target;
    rows.push({test:'message box loses focus before the first paste',pass:(stopped&&fileTarget===undefined)||fileTarget==='prompt-textarea',fileTarget,stopped});
    // The settings update may fail AFTER changeNotesDirectory already committed (e.g. proxy reconfiguration).
    const D=makePaper('D');
    await open(D);
    const src=store.resolveNotePath(D),dest=path.join(other,path.basename(src));
    fs.mkdirSync(other,{recursive:true});
    fs.writeFileSync(dest,'TARGET_DIR_D');
    const realProxy=ai.applyProxyConfig;
    let failureInjected=false;
    ai.applyProxyConfig=async()=>{failureInjected=true;throw Error('simulated proxy failure')};
    try {
      await run("q('btn-open-settings').click();q('cfg-notes-dir').value="+JSON.stringify(other)+";q('cfg-ai-proxy').value='';q('btn-save-settings').click()");
      await until(()=>run("return !st.isSavingSettings"));
    } finally {ai.applyProxyConfig=realProxy}
    await run("q('btn-cancel-settings').click()");
    const current=await onScreen();
    const active=path.join(store.getConfig().notesDir,path.basename(src));
    await run("q('btn-reveal-note').click();q('btn-capture-ai-reply').click()");
    await sleep(250);
    const afterCapture=await onScreen();
    rows.push({test:'late settings failure preserves consistent note target',
      pass:failureInjected&&current.path===active&&current.label===active&&revealed===active&&afterCapture.text===read(active),failureInjected,
      revealedDir:path.basename(path.dirname(revealed)),captureOnDisk:read(active).includes('LOCAL_CAPTURE_B'),captureVisible:afterCapture.text.includes('LOCAL_CAPTURE_B'),
      storageDir:path.basename(path.dirname(active)),activePathDir:path.basename(path.dirname(current.path)),labelDir:path.basename(path.dirname(current.label)),showsNewText:current.text==='TARGET_DIR_D'});
    ai.destroy();w.destroy();server.close();
  }
  app.whenReady().then(check).catch(err=>rows.push({error:err.stack||String(err)})).finally(()=>{
    fs.writeFileSync(path.join(temp,'results.json'),JSON.stringify(rows));app.exit(0);
  });
}




