'use strict';

const assert = require('node:assert/strict');
const {test}=require('node:test');
const vm=require('node:vm');
const {sendMessage,newChat}=require('./messaging');

const prompt='Explain  fixture A\nthen check B.';
function fixture(options={}) {
  const events=[];
  let composerText=options.draftText || '',focus=null,session=options.draft?'':(options.session || 'native-a');
  let prior=options.priorPrompt?[options.priorPrompt]:[],sends=0,moveCount=0,clicks=0;
  let elapsed=0;
  const rect={x:100,y:100,width:30,height:25,top:100,bottom:125,left:100,right:130};
  const composer={offsetParent:{},getBoundingClientRect:()=>rect,get innerText(){return composerText;},get textContent(){return composerText;},focus(){focus=composer;},contains:node=>node===composer};
  const spare={...composer,focus(){focus=spare;}};
  const button={offsetParent:{},disabled:options.disabled===true,className:options.disabled?'disabled':'chat-input-v2-send-button',classList:{contains:c=>options.disabled&&c==='disabled'},
    getAttribute:()=>null,getBoundingClientRect:()=>rect,contains:n=>n===button};
  const spareButton={...button};
  const hidden={...button,offsetParent:null,getBoundingClientRect:()=>({width:0,height:0})};
  const initial={offsetParent:{},getClientRects:()=>session?[]:[rect]};
  function rows() {
    return [...new Set([...(options.priorIds || []),...(session?[session]:[])])].map(id=>({offsetParent:{},getAttribute:()=>id,
      querySelector:selector=>selector.includes('taskItemSelected') && (id===session || options.ambiguousSelection)?{offsetParent:{}}:null}));
  }
  function turns() {return prior.map(text=>{
    const body={offsetParent:{},innerText:text,textContent:text};
    const turn={offsetParent:{},querySelectorAll:()=>[user]};
    const user={offsetParent:{},closest:()=>turn,querySelectorAll:()=>[body]};return turn;
  });}
  const sidebar={offsetParent:{},className:'task-list-panel',querySelectorAll:()=>rows()};
  const document={
    get activeElement(){return focus;},
    body:{get innerText(){return options.bodyEcho || sends?prompt:'Earlier unrelated report';}},
    querySelector(selector){
      if(selector.includes('initial-chat-panel'))return session?null:initial;
      if(selector.includes('taskItemSelected'))return session?{closest:()=>({getAttribute:()=>session})}:null;
      if(selector.includes('soloaisidebar')||selector==='.task-list-panel')return sidebar;
      if(selector.includes('input-box-editable'))return options.noComposer?null:composer;
      if(selector.includes('send-button'))return options.noButton?null:button;
      return null;
    },
    querySelectorAll(selector){
      if(selector.includes('task-list-row-wrapper'))return rows();
      if(selector==='.turn.turn--last')return options.ambiguousTurn?turns():turns().slice(-1);
      if(selector==='.turn')return turns();
      if(selector.includes('input-box-editable'))return options.noComposer?[]:options.ambiguousComposer?[composer,spare]:[composer];
      if(selector.includes('send-button'))return options.noButton?[]:options.ambiguousButton?[button,spareButton]:options.hiddenFirst?[hidden,button]:[button];
      if(selector.includes('taskItemSelected'))return session?[{closest:()=>({getAttribute:()=>session})}]:[];
      return [];
    },
    elementFromPoint(){return options.coveredAfterHover&&moveCount?{className:'other-control'}:button;}
  };
  const evaluate=expression=>vm.runInNewContext(expression,{document,window:{innerHeight:800,innerWidth:1200,getComputedStyle:()=>({display:'block',visibility:'visible'})}});
  function dispatch(){
    sends++;const text=composerText;composerText='';
    if(options.clearOnly)return;
    if(options.draft)session=options.createdSession || 'native-new';
    if(options.afterSession)session=options.afterSession;
    prior.push(options.wrongRenderedPrompt?'Different native user request':text);
  }
  const driver={traeAdapter:{environment:{target:{workspaceKind:'agent'}}},config:{composerSelectors:['.chat-input-v2-input-box-editable'],sendButtonSelectors:['button.chat-input-v2-send-button'],postActionDelayMs:0,sendTrigger:options.trigger || 'button'},
    _submissionClock:{now:()=>elapsed,sleep:async ms=>{elapsed+=ms;}},
    checkTaskReviewGate:async()=>options.review || (options.reviewOnHover&&moveCount?{awaitingReview:true,reviewCount:1}:{awaitingReview:false,taskCompleted:false,reviewCount:0}),
    resolveTaskReviewGate:async()=>{clicks++;return {success:true};},
    checkForApprovalDialog:async()=>options.approval || (options.approvalOnHover&&moveCount?{needsApproval:true,dialogType:'question'}:{needsApproval:false}),
    getActiveSoloChat:async()=>({mode:'solo',active:session?{sessionId:session}:null}),
    _waitForExpression:async expression=>Boolean(evaluate(expression)),
    async typeMessage(text){composerText=text;},
    client:{async send(method,payload){
      events.push({method,...payload});
      if(method==='Runtime.evaluate')return {result:{value:JSON.parse(JSON.stringify(evaluate(payload.expression)))}};
      if(method==='Input.insertText'){
        composerText=options.collapseWhitespace?payload.text.replace(/\s+/g,' '):payload.text;
        if(options.switchAfterTyping)session='native-other';
        if(options.loseFocus)focus=null;
        return {};
      }
      if(method==='Input.dispatchKeyEvent'){
        if(payload.key==='Backspace'&&payload.type==='keyDown')composerText='';
        if(payload.key==='Enter'&&payload.type==='keyDown')dispatch();return {};
      }
      if(method==='Input.dispatchMouseEvent'){
        if(payload.type==='mouseMoved'){moveCount++;if(options.switchOnHover)session='native-other';}
        if(payload.type==='mouseReleased')dispatch();return {};
      }
      throw Error('Unexpected native fixture method '+method);
    }}
  };
  return {driver,events,sends:()=>sends,reviewClicks:()=>clicks,composer:()=>composerText};
}
async function rejectsUnsent(f,options={}) {
  await assert.rejects(()=>sendMessage(f.driver,prompt,options),e=>e.details?.submissionDispatched!==true);
  assert.equal(f.sends(),0);assert.equal(f.events.filter(e=>e.type==='mousePressed'||e.key==='Enter').length,0);
}
async function rejectsUncertain(f,options={}) {
  await assert.rejects(()=>sendMessage(f.driver,prompt,options),e=>e.code==='SEND_FAILED'&&e.details?.submissionDispatched===true);
  assert.equal(f.sends(),1);
}

test('native submission returns its exact observed selected user-turn receipt, preserving multiline whitespace', async()=>{
  const f=fixture();const receipt=await sendMessage(f.driver,prompt,{expectedSessionId:'native-a'});
  assert.equal(f.sends(),1);assert.equal(receipt?.version,1);assert.equal(receipt?.sessionId,'native-a');assert.equal(receipt?.promptText,prompt);
});
test('native draft submission binds the actual newly selected native conversation, not a previous sidebar row',async()=>{
  const f=fixture({draft:true,priorIds:['old-a','old-b']});const receipt=await sendMessage(f.driver,prompt);
  assert.equal(f.sends(),1);assert.equal(receipt?.sessionId,'native-new');assert.equal(receipt?.promptText,prompt);
});
test('global body echo and composer clearing do not acknowledge an unrendered native submission',async()=>{
  await rejectsUncertain(fixture({bodyEcho:true,clearOnly:true}));
});
test('native send receipt fails when a different current user body is rendered despite the global body echo',async()=>{
  await rejectsUncertain(fixture({bodyEcho:true,wrongRenderedPrompt:true}));
});
test('native send receipt fails after a different selected session receives the same prompt',async()=>{
  await rejectsUncertain(fixture({afterSession:'native-other'}),{expectedSessionId:'native-a'});
});
test('an identical prior native prompt cannot certify a submission which only cleared the draft',async()=>{
  await rejectsUncertain(fixture({priorPrompt:prompt,clearOnly:true,bodyEcho:true}));
});
test('an observed additional mounted exact user turn can confirm a legitimately repeated prompt',async()=>{
  const f=fixture({priorPrompt:prompt});const receipt=await sendMessage(f.driver,prompt,{expectedSessionId:'native-a'});
  assert.equal(receipt?.promptText,prompt);assert.equal(f.sends(),1);
});
test('fresh draft cannot acknowledge a known prior conversation as its newly created session',async()=>{
  await rejectsUncertain(fixture({draft:true,createdSession:'old-a',priorIds:['old-a']}));
});
for(const [name,option] of [
  ['ambiguous current composer',{ambiguousComposer:true}],['ambiguous native send button',{ambiguousButton:true}],
  ['missing native send button',{noButton:true}],['changed active selection after typing',{switchAfterTyping:true}],
  ['pointer hover changes active native selection',{switchOnHover:true}],['pointer hover places a different control over send',{coveredAfterHover:true}],
  ['meaningful whitespace changed during typing',{collapseWhitespace:true}],['keyboard focus changed during typing',{trigger:'keyboard',loseFocus:true}],
  ['previous review gate still has pending files',{review:{awaitingReview:true,reviewCount:1}}],
  ['native review observation was unconfirmed',{review:{awaitingReview:false,error:'offline fixture unavailable'}}],
  ['previous approval card still visible',{approval:{needsApproval:true,dialogType:'question'}}],
  ['native approval observation was unconfirmed',{approval:{needsApproval:false,transient:true}}]
])test(`native composer admission rejects ${name}`,async()=>{
  const f=fixture(option);await rejectsUnsent(f);assert.equal(f.reviewClicks(),0);
});
test('native submission does not erase a human draft before native dispatch',async()=>{
  const f=fixture({draftText:'Preserve this unsent human draft'});await rejectsUnsent(f);
  assert.equal(f.composer(),'Preserve this unsent human draft');assert.equal(f.events.filter(e=>e.key==='Backspace').length,0);
});
test('opening a standalone new chat cannot silently keep changes from an unrelated pending native review',async()=>{
  const f=fixture({review:{awaitingReview:true,reviewCount:1}});
  await assert.rejects(()=>newChat(f.driver));assert.equal(f.reviewClicks(),0);
});

test('an explicitly prepared new native draft cannot silently send into an already selected conversation',async()=>{
  await rejectsUnsent(fixture(),{expectDraft:true});
});
test('a confirmed native composer still supports the explicitly configured trusted keyboard trigger',async()=>{
  const f=fixture({trigger:'keyboard'});const receipt=await sendMessage(f.driver,prompt,{expectedSessionId:'native-a'});
  assert.equal(receipt.promptText,prompt);assert.equal(f.sends(),1);assert.equal(f.events.filter(e=>e.key==='Enter'&&e.type==='keyDown').length,1);
});
test('a hidden native send control does not hide the unique visible trusted control',async()=>{
  const f=fixture({hiddenFirst:true});const receipt=await sendMessage(f.driver,prompt);assert.equal(receipt.sessionId,'native-a');assert.equal(f.sends(),1);
});
test('native submission uses maintained composer and send controls instead of broad editor fallback selectors',async()=>{
  const f=fixture();f.driver.config.composerSelectors.push('textarea','[contenteditable=true]');f.driver.config.sendButtonSelectors.push('button[type=submit]','[class*=send]');
  const receipt=await sendMessage(f.driver,prompt);assert.equal(receipt.promptText,prompt);assert.equal(f.sends(),1);
  const expression=f.events.find(item=>item.method==='Runtime.evaluate').expression;assert.ok(!expression.includes('"textarea"'));assert.ok(!expression.includes('"button[type=submit]"'));
});

for(const [name,options] of [['file review',{reviewOnHover:true}],['approval',{approvalOnHover:true}]])test(`a native ${name} appearing after pointer hover cannot authorize the earlier planned send`,async()=>{
  const f=fixture(options);await rejectsUnsent(f);assert.equal(f.reviewClicks(),0);assert.equal(f.composer(),prompt);
});

test('the admitted hard deadline callback runs immediately before trusted native dispatch, never after it',async()=>{
  const f=fixture();let checks=0;
  await assert.rejects(()=>sendMessage(f.driver,prompt,{beforeDispatch:()=>{checks++;throw Object.assign(new Error('fixture expired'),{code:'QUEUE_DEADLINE_EXPIRED'});}}),error=>error.code==='QUEUE_DEADLINE_EXPIRED'&&error.details?.submissionDispatched!==true);
  assert.equal(checks,1);assert.equal(f.sends(),0);assert.equal(f.composer(),prompt);
});
