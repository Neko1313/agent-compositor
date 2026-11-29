import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,readFile,readdir,stat,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';

const root=resolve(import.meta.dirname,'../..');
const output=resolve(process.env.VISUAL_OUTPUT??'dist/visual-main-draft');
const draft='DRAFT_BEFORE_FIRST_MESSAGE';
await mkdir(output,{recursive:true});
assert.equal(await stat(join(output,'report.json')).then(()=>true,()=>false),false,'Use a fresh VISUAL_OUTPUT');
const report={ok:false,checks:[],screenshots:[],errors:[]};
const runtime=Object.fromEntries(['PATH','LANG','LC_ALL','TMPDIR','PYTHON'].flatMap(key=>
  process.env[key]===undefined?[]:[[key,process.env[key]]]));
const server=spawn('bun',['tools/visual/server.mjs'],{cwd:root,env:{...runtime,
  VISUAL_RECOVERY:'1',VISUAL_IDENTITY_PLUGIN:'todos',VISUAL_OUTPUT:output,AGENT_GRAPHICS:'off'},stdio:['ignore','pipe','inherit']});
const ended=new Promise(done=>server.once('close',done));
let browser,page;

async function observe(read,accept) {
  const deadline=Date.now()+15000;
  let actual;
  while(Date.now()<deadline){
    actual=await read().catch(()=>undefined);
    if(accept(actual))return actual;
    await delay(25);
  }
  throw Error(`Expected a saved draft, last observation ${JSON.stringify(actual)}`);
}

try {
  const url=await new Promise((done,fail)=>{
    let printed='';
    const timeout=setTimeout(()=>fail(Error('Bench startup timed out')),15000);
    server.once('error',error=>{clearTimeout(timeout);fail(error);});
    void ended.then(code=>{clearTimeout(timeout);fail(Error('Bench exited '+code));});
    server.stdout.on('data',chunk=>{
      printed+=chunk;
      const match=printed.match(/VISUAL_URL=(http\S+)\s/);
      if(match){clearTimeout(timeout);done(match[1]);}
    });
  });
  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?
    {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})});
  page=await browser.newPage({viewport:{width:1400,height:1100}});
  page.setDefaultTimeout(15000);
  page.on('pageerror',error=>report.errors.push(error.message));
  await page.goto(url);
  const wait=value=>page.waitForFunction(value=>visual.text().includes(value),value);
  const waitDraft=()=>page.waitForFunction(value=>visual.text().split('\n').some(row=>row.includes('› '+value)),draft);
  const capture=async name=>{
    await page.locator('#terminal').screenshot({path:join(output,name)});
    report.screenshots.push(name);
  };
  const restart=async()=>{
    const generation=await page.evaluate(()=>visual.generation);
    await page.getByRole('button',{name:'Restart session'}).click();
    await page.waitForFunction(old=>visual.generation>old,generation);
  };

  await wait('Describe your task');
  await page.keyboard.type(draft);
  await waitDraft();
  const identity=JSON.parse(await readFile(join(output,'fixture-identity.json'),'utf8'));
  const directory=join(identity.state,'main-drafts-v3');
  await observe(async()=>{
    const names=(await readdir(directory)).filter(name=>name.endsWith('.json'));
    const rows=await Promise.all(names.map(async name=>JSON.parse(await readFile(join(directory,name),'utf8'))));
    return rows.sort((a,b)=>b.revision-a.revision)[0]?.text;
  },current=>current===draft);

  await restart();
  await waitDraft();
  assert.ok(!(await page.evaluate(()=>visual.text())).includes('RECOVERY_RETRIED'));
  await capture('01-restored-unsent.png');
  report.checks.push('The Ink composer restores the first unsent message after a PTY restart');

  await page.keyboard.press('Enter');
  await wait('RECOVERY_RETRIED');
  await wait('Describe your task');
  await capture('02-explicitly-sent.png');
  await restart();
  await wait('Describe your task');
  await wait('RECOVERY_RETRIED');
  const reopened=await page.evaluate(()=>visual.text());
  assert.ok(!reopened.split('\n').some(row=>row.includes('› '+draft)));
  assert.equal(reopened.match(/RECOVERY_RETRIED/g)?.length,1);
  report.checks.push('Explicit Enter produces one response and clears the recovered composer');
  report.ok=report.errors.length===0;
} catch(error) {
  report.errors.push(String(error));
  if(page){
    await writeFile(join(output,'failure.txt'),await page.evaluate(()=>visual.text()).catch(()=>''));
    await page.screenshot({path:join(output,'failure.png')}).catch(()=>{});
  }
} finally {
  await browser?.close();
  if(server.exitCode===null){server.kill('SIGTERM');await ended;}
  await writeFile(join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
  if(!report.ok)process.exitCode=1;
}
