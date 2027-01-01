'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const vm=require('node:vm');
const {_setToggle,_typeIntoInput,_setDropdown,_listDropdownOptions}=require('./settings-handlers/controls');
const {_clickSidebarItem}=require('./settings-handlers/navigation-content');
const {dedupeNormalizedSettingItems}=require('./settings-handlers/common');

const rect=()=>({x:10,y:10,left:10,top:10,width:100,height:30});
function node(properties={}){return Object.assign({getBoundingClientRect:rect,getAttribute:()=>null,querySelector:()=>null,querySelectorAll:()=>[],parentElement:null},properties);}
function vmClient(document,input=[]){
  const style=el=>({visibility:el?.hidden?'hidden':'visible',display:el?.hidden?'none':'block'});
  const window={getComputedStyle:style};
  return {send:async(method,params)=>{
    if(method!=='Runtime.evaluate'){input.push({method,params});return {};}
    const value=vm.runInNewContext(params.expression,{document,window,getComputedStyle:style,
      PointerEvent:class{constructor(type){this.type=type;}},MouseEvent:class{constructor(type){this.type=type;}},
      Event:class{constructor(type){this.type=type;}}});
    return {result:{value}};
  }};
}
function toggleRows({duplicate=false,hiddenFirst=false,disabled=false}={}){
  let changed=0;
  const make=(hidden=false)=>{
    const input=node({checked:false,disabled,dispatchEvent(event){if(event.type==='click'){changed++;this.checked=!this.checked;}},click(){changed++;this.checked=!this.checked;}});
    const label=node({innerText:'Auto Save',textContent:'Auto Save',click(){}});
    const row=node({hidden,querySelector:selector=>selector.includes('checkbox')?input:selector.includes('item-label')?label:null,
      querySelectorAll:selector=>selector.includes('checkbox')?[input]:[],contains:()=>true});
    label.closest=()=>row;input.parentElement=row;label.parentElement=row;
    return {row,label,input};
  };
  const a=make(hiddenFirst),b=make();
  const rows=duplicate?[a,b]:[a];
  const document={querySelectorAll:selector=>selector.includes('item-label')?rows.map(x=>x.label):selector.includes('item-container')?rows.map(x=>x.row):[],querySelector:()=>null};
  return {a,b,document,get changed(){return changed;}};
}
test('ordinary workbench toggle never dispatches against a hidden or ambiguous row',async()=>{
  for(const opts of [{duplicate:true},{hiddenFirst:true},{disabled:true}]){
    const f=toggleRows(opts);
    await _setToggle(vmClient(f.document),'Auto Save',true);
    assert.equal(f.changed,0,JSON.stringify(opts));
  }
});
test('ordinary workbench toggle resolves the sole visible row when another section left a hidden duplicate',async()=>{
  const f=toggleRows({duplicate:true,hiddenFirst:true});
  const result=await _setToggle(vmClient(f.document),'Auto Save',true);
  assert.match(result,/toggled to: true/);
  assert.equal(f.a.input.checked,false);
  assert.equal(f.b.input.checked,true);
});
test('workbench text entry refuses read-only and disabled inputs',async()=>{
  for(const flags of [{readOnly:true},{disabled:true}]){
    const input=node({value:'14',...flags,dispatchEvent:()=>{}});
    const label=node({innerText:'Font Size',textContent:'Font Size'}),row=node({
      querySelector:selector=>selector.includes('item-label')?label:input,
      querySelectorAll:selector=>selector.includes('input')?[input]:[]
    });
    label.closest=()=>row;label.parentElement=row;input.parentElement=row;
    const document={querySelectorAll:selector=>selector.includes('item-label')?[label]:selector.includes('item-container')?[row]:[],querySelector:()=>null};
    await _typeIntoInput(vmClient(document),'Font Size','15');
    assert.equal(input.value,'14');
  }
});
test('read projection does not present repeated writable labels as one unambiguous setting',()=>{
  const item={label:'Auto Save',hasToggle:true,visible:true,toggleChecked:false};
  const [result]=dedupeNormalizedSettingItems([item,{...item,toggleChecked:true}]);
  assert.equal(result.ambiguous,true);
  assert.equal(result.controlType,'display');
});

function dropdownClient({alreadyOpen=false,duplicate=false}={}){
  const events=[];let optionsRead=0;
  const client={send:async(method,params)=>{
    if(method!=='Runtime.evaluate'){events.push({method,params});return {};}
    const expression=params.expression;
    if(expression.includes('const trigger = row.querySelector') && expression.includes('alreadyOpen'))return {result:{value:JSON.stringify({controlsId:'owned-menu',x:10,y:10,alreadyOpen})}};
    if(expression.includes('querySelectorAll(\'[role="option"]\')')){
      optionsRead++;return {result:{value:JSON.stringify(duplicate?[{label:'Compact',x:1,y:2},{label:'Compact',x:3,y:4}]:[{label:'Compact',x:1,y:2}])}};
    }
    return {result:{value:true}};
  }};
  return {client,events,get optionsRead(){return optionsRead;}};
}
test('duplicate dropdown option labels never authorize selecting the first visible option',async()=>{
  const f=dropdownClient({duplicate:true});
  await _setDropdown(f.client,'Layout','Compact',false);
  // An initial menu-open press is allowed; an option click is not.
  assert.equal(f.events.filter(x=>x.method==='Input.dispatchMouseEvent'&&x.params.type==='mouseReleased').length,1);
});
test('listing a dropdown that the user already opened does not dismiss it',async()=>{
  const f=dropdownClient({alreadyOpen:true});
  const choices=await _listDropdownOptions(f.client,'Layout',false);
  assert.deepEqual(choices,['Compact']);
  assert.equal(f.events.filter(x=>x.method==='Input.dispatchKeyEvent').length,0);
});

test('successfully clicked workbench sidebar row must be verified as selected before old content is returned',async()=>{
  // Ordinary DOM observation: click dispatch acknowledged, previous section
  // remained selected and previously-rendered setting content is still visible.
  const observed=[];
  const client={send:async(method,params)=>{
    if(method!=='Runtime.evaluate')return {};
    const source=params.expression;
    if(source.includes('requestedVisible'))return {result:{value:{status:'already_visible'}}};
    if(source.includes('window.__radixClick = function'))return {result:{value:'installed'}};
    if(source.includes('matchedText')||source.includes('settingsSectionAction')){
      observed.push('click');return {result:{value:{ok:true,matchedText:'Appearance',before:{section:'General',token:1,ready:true}}}};
    }
    return {result:{value:JSON.stringify({section:'General',token:1,ready:true,count:1,items:[{label:'Auto Save'}],type:'standard'})}};
  }};
  const result=await _clickSidebarItem(client,'Appearance',30);
  assert.ok(!String(result).startsWith('clicked:'),String(result));
});

test('an active sidebar style with the previous body is not accepted on retry until content changes',async()=>{
  let active='General',bodySection='General';
  const rows={General:node({querySelector:()=>({textContent:'Auto Save'})}),
    Appearance:node({querySelector:()=>({textContent:'Color Scheme'})})};
  const body=node({querySelectorAll:()=>[rows[bodySection]]});
  const sections=['General','Appearance'].map(section=>node({
    classList:{contains:value=>value==='active'&&active===section},
    querySelector:()=>({textContent:section}),
    dispatchEvent:event=>{if(event.type==='click') active=section;}
  }));
  const sidebar=node({querySelectorAll:()=>sections});
  const document={
    querySelector:()=>null,
    querySelectorAll:selector=>selector==='.icube-settings-sidebar-container'?[sidebar]:
      selector.includes('.icube-settings-content-body')?[body]:
      selector.includes('.settings-sidebar-menu-item')?sections:[]
  };
  const client=vmClient(document);
  assert.match(await _clickSidebarItem(client,'Appearance',20),/did not confirm/);
  assert.equal(active,'Appearance');
  assert.match(await _clickSidebarItem(client,'Appearance',20),/did not confirm/);
  bodySection='Appearance';
  assert.equal(await _clickSidebarItem(client,'Appearance',50),'clicked: Appearance');
});
