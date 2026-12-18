/* REDLINE — consolidated JavaScript, 4.2 (Firebase + GitHub Pages).
   Runtime: index.html + styles.css + app.js.
   All sections remain isolated in their original scopes.
   Edit Firebase project metadata in section 1. */

/* ================ 1. FIREBASE PROJECT CONFIGURATION ================ */
/* Firebase web-app configuration supplied by the campaign owner.
   Client configuration is not an authorization mechanism; Firestore rules enforce access. */
window.REDLINE_FIREBASE_CONFIG = Object.freeze({
  apiKey: "AIzaSyDvWCpKatIPoLQtLtmLEXXv9jC0Eqixuqs",
  authDomain: "rolls-5e61c.firebaseapp.com",
  projectId: "rolls-5e61c",
  storageBucket: "rolls-5e61c.firebasestorage.app",
  messagingSenderId: "788331008170",
  appId: "1:788331008170:web:60eaf0268d9a88ca3980d3",
  measurementId: "G-S2M51D9YZ6"
});
;

/* ================ 2. SHARED SYNCHRONIZATION ENGINE ================ */
/* Shared campaign synchronization. This module is independent of Firebase for testing. */
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.RedlineCloud=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  const FRAGMENT_LENGTH=200000,MAX_PARTS=12,MAX_WRITE_PARTS=6;
  const validID=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
  function canonicalPayload(state){
    // Device-specific selection and animation preferences are never shared.
    return JSON.stringify({...state,wheel:{character:'',duration:4}},(_key,value)=>{
      if(!value||typeof value!=='object'||Array.isArray(value))return value;
      return Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]));
    });
  }
  function splitPayload(payload){
    if(typeof payload!=='string'||!payload.length)throw Error('Empty campaign snapshot.');
    const parts=[];
    for(let i=0;i<payload.length;){
      let end=Math.min(i+FRAGMENT_LENGTH,payload.length);
      // Do not split a Unicode surrogate pair between document strings.
      if(end<payload.length&&payload.charCodeAt(end-1)>=0xd800&&payload.charCodeAt(end-1)<=0xdbff)end--;
      parts.push(payload.slice(i,end));i=end;
    }
    if(parts.length>MAX_WRITE_PARTS)throw Error('Campaign is too large to synchronize (approximately 1.2 million characters). Export a backup and reduce image/list sizes.');
    return parts;
  }
  function joinPayload(parts,revision,count){
    if(!Number.isSafeInteger(revision)||revision<1||!Number.isSafeInteger(count)||count<1||count>MAX_PARTS||parts.length!==count)throw Error('Invalid cloud campaign manifest.');
    return parts.map((p,i)=>{
      if(!p||p.index!==i||p.revision!==revision||typeof p.payload!=='string')throw Error('Campaign snapshot is incomplete or inconsistent.');
      return p.payload;
    }).join('');
  }
  function roleFor(meta,uid){
    if(!meta||!uid)return '';
    if(meta.ownerId===uid)return 'gm';
    if(Array.isArray(meta.editors)&&meta.editors.includes(uid))return 'editor';
    if(Array.isArray(meta.viewers)&&meta.viewers.includes(uid))return 'viewer';
    return '';
  }
  const canEdit=role=>role==='gm'||role==='editor';
  class ConflictError extends Error{constructor(){super('Another collaborator changed this campaign. Your unsynced draft is retained.');this.code='redline/conflict';}}
  class Session{
    constructor({backend,id,uid,apply,status,readDraft,writeDraft,clearDraft}){
      Object.assign(this,{backend,id,uid,apply,status,readDraft,writeDraft,clearDraft});
      this.meta=null;this.revision=0;this.base='';this.pending=null;this.phase='connecting';this.disposed=false;
      this.working=false;this.refreshing=false;this.observedRevision=0;this.stop=null;this.watchFailed=false;this.message='';
    }
    get role(){return roleFor(this.meta,this.uid);}
    get editable(){return canEdit(this.role)&&this.phase!=='conflict'&&this.phase!=='revoked'&&this.phase!=='connecting';}
    report(phase,message=''){
      if(this.disposed)return;
      this.phase=phase;this.message=message;this.status?.(this);
    }
    cache(){
      if(this.pending!==null)this.writeDraft?.({revision:this.revision,payload:this.pending});
      else this.clearDraft?.();
    }
    async connect(){
      const remote=await this.backend.read(this.id);
      if(this.disposed)return;
      this.meta=remote.meta;this.revision=remote.meta.revision;this.base=remote.payload;
      if(!this.role)throw Error('You are not authorized for this campaign.');
      // Validate and render the server version before making any local draft eligible for sync.
      this.apply(remote.payload);
      const draft=this.readDraft?.();
      if(draft&&typeof draft.payload==='string'&&draft.payload!==this.base){
        this.pending=draft.payload;
        try{this.apply(this.pending);}catch{this.pending=null;this.cache();throw Error('Unsynced local draft was invalid.');}
        if(!canEdit(this.role))this.report('revoked','Your role is now view-only. Export your retained draft or reload the cloud campaign.');
        else if(draft.revision!==this.revision)this.report('conflict','A saved draft conflicts with a newer cloud revision. Export it before reloading the campaign.');
        else{this.report('pending');this.flush();}
      }else{this.pending=null;this.cache();this.report('synced');}
      this.attachWatch();
    }
    attachWatch(){
      if(this.disposed)return;
      this.stop?.();this.watchFailed=false;
      this.stop=this.backend.watch(this.id,meta=>this.notice(meta),error=>{
        this.watchFailed=true;this.listenerError(error);
      });
    }
    stage(payload){
      if(payload===this.base&&this.pending===null)return;
      if(payload===this.pending)return;
      if(this.disposed||!this.editable)throw Error('This campaign is read-only or syncing is paused.');
      this.pending=payload;this.cache();
      this.report('pending');this.flush();
    }
    async flush(){
      if(this.disposed||this.working||this.phase==='conflict'||this.phase==='revoked'||!canEdit(this.role)||this.pending===null)return;
      this.working=true;
      try{
        while(!this.disposed&&this.pending!==null){
          const payload=this.pending;
          const expected=this.revision;
          this.report('saving');
          const meta=await this.backend.write(this.id,expected,payload);
          if(this.disposed)return;
          const accessChanged=this.phase==='revoked';
          this.meta=meta;this.revision=meta.revision;this.base=payload;
          if(this.pending===payload)this.pending=null;
          this.cache();
          if(accessChanged)return;
        }
        this.report('synced');
        if(this.watchFailed)this.attachWatch();
      }catch(error){
        if(!this.disposed){
          this.cache();
          this.report(error?.code==='redline/conflict'?'conflict':error?.code==='permission-denied'?'revoked':'offline',error?.message||'Cloud save failed. Your local draft is retained.');
        }
      }finally{
        this.working=false;
        if(!this.disposed&&this.phase==='synced'&&this.observedRevision>this.revision)this.refresh();
      }
    }
    notice(meta){
      if(this.disposed)return;
      if(!meta||!roleFor(meta,this.uid)){this.report('revoked','Your campaign access has been removed.');return;}
      // Membership changes also arrive without a campaign revision increment.
      this.meta={...meta,revision:this.revision};
      if(!canEdit(this.role)&&this.pending!==null){
        this.cache();this.report('revoked','Your editing permission was removed. Export your unsynced draft.');return;
      }
      this.observedRevision=Math.max(this.observedRevision,meta.revision);
      if(meta.revision>this.revision&&!this.working&&this.phase!=='conflict'){
        if(this.pending!==null){this.report('conflict','Another collaborator changed the campaign before this draft could be saved.');return;}
        this.refresh();
      }else if(!this.working&&this.phase==='offline'&&this.pending!==null){this.flush();}
      else if(!this.working&&this.phase==='offline'&&this.pending===null)this.report('synced');
      else this.status?.(this);
    }
    listenerError(error){
      if(this.disposed)return;
      this.report(error?.code==='permission-denied'?'revoked':'offline',error?.message||'Cloud connection unavailable.');
    }
    async refresh({discard=false}={}){
      if(this.disposed||this.working||this.refreshing)return;
      if(this.pending!==null&&!discard){this.report('conflict','Export your unsynced draft before reloading.');return;}
      this.refreshing=true;
      try{
        const remote=await this.backend.read(this.id);
        if(this.disposed)return;
        // A user could edit while an ordinary background refresh is awaiting data.
        if(this.pending!==null&&!discard){this.report('conflict','A local change was made during refresh.');return;}
        if(remote.meta.revision<this.revision||this.working)return;
        if(!roleFor(remote.meta,this.uid))throw Error('You are not authorized for this campaign.');
        this.apply(remote.payload);
        this.meta=remote.meta;this.revision=remote.meta.revision;this.base=remote.payload;
        this.pending=null;this.cache();this.report('synced');
        if(this.watchFailed)this.attachWatch();
      }catch(error){if(!this.disposed)this.report(error?.code==='permission-denied'?'revoked':'offline',error.message);}
      finally{
        this.refreshing=false;
        if(!this.disposed&&this.phase==='synced'&&this.pending===null&&this.observedRevision>this.revision)this.refresh();
      }
    }
    async retry(){
      if(this.disposed||this.working||this.refreshing)return;
      if(this.pending===null){await this.refresh();return;}
      if(this.phase==='conflict')return;
      if(this.phase==='revoked'){
        // Verify restored access and the exact revision before retrying a retained draft.
        try{
          const remote=await this.backend.read(this.id);
          if(this.disposed)return;
          this.meta=remote.meta;
          if(!canEdit(this.role)){this.report('revoked','Your draft is retained, but this account cannot edit.');return;}
          if(remote.meta.revision!==this.revision){this.report('conflict','The cloud revision changed. Export your draft before reloading.');return;}
          this.report('pending');
        }catch(error){if(!this.disposed)this.report('revoked',error?.message||'Campaign access is unavailable.');return;}
      }
      await this.flush();
    }
    disconnect(){this.disposed=true;this.stop?.();this.cache();}
  }
  return {MAX_PARTS,FRAGMENT_LENGTH,validID,canonicalPayload,splitPayload,joinPayload,roleFor,canEdit,ConflictError,Session};
});
;

/* ================ 3. FIREBASE SDK BRIDGE ================ */
/* Firebase modular web SDK. Imported only when cloud features are enabled. */
(function(){
  'use strict';
  const CLOUD=window.RedlineCloud;
  const SDK='https://www.gstatic.com/firebasejs/13.5.1/';
  let initialization;
  function load(){
    if(!initialization)initialization=build().catch(error=>{initialization=null;throw error;});
    return initialization;
  }
  async function build(){
    if(!/^https?:$/.test(location.protocol))throw Error('Cloud sync needs HTTP or HTTPS. Start a local HTTP server or host the site.');
    if(!window.REDLINE_FIREBASE_CONFIG)throw Error('Firebase configuration is missing.');
    let F,A,D;
    try{[F,A,D]=await Promise.all([import(SDK+'firebase-app.js'),import(SDK+'firebase-auth.js'),import(SDK+'firebase-firestore.js')]);}
    catch(cause){const error=Error('Firebase SDK could not load. Check internet access, content blockers and browser console.');error.code='redline/sdk-load';error.cause=cause;throw error;}
    const app=F.getApps().length?F.getApp():F.initializeApp(window.REDLINE_FIREBASE_CONFIG);
    const auth=A.getAuth(app),db=D.getFirestore(app);
    const root=id=>D.doc(db,'redlineCampaigns',id);
    const part=(id,index)=>D.doc(db,'redlineCampaigns',id,'parts',String(index));
    function checkedMeta(snapshot){
      if(!snapshot.exists())throw Error('Campaign not found or you have not been invited.');
      const m=snapshot.data();
      if(!CLOUD.validID(m.ownerId)||typeof m.name!=='string'||!Array.isArray(m.editors)||!Array.isArray(m.viewers)||!Number.isSafeInteger(m.revision)||m.revision<1||!Number.isSafeInteger(m.partCount)||m.partCount<1||m.partCount>CLOUD.MAX_PARTS)throw Error('Invalid cloud campaign manifest.');
      return m;
    }
    function checkID(id){if(!CLOUD.validID(id))throw Error('Enter a valid campaign or account ID.');}
    async function read(id){
      checkID(id);
      // All snapshot parts are read at one transactional revision.
      return D.runTransaction(db,async tx=>{
        const m=checkedMeta(await tx.get(root(id)));
        const docs=await Promise.all(Array.from({length:m.partCount},(_,i)=>tx.get(part(id,i))));
        return {meta:m,payload:CLOUD.joinPayload(docs.map(s=>s.exists()?s.data():null),m.revision,m.partCount)};
      });
    }
    async function create(name,payload){
      if(!auth.currentUser)throw Error('Sign in before creating a campaign.');
      const title=String(name).trim();if(!title||title.length>80)throw Error('Campaign name must be 1–80 characters.');
      const id=D.doc(D.collection(db,'redlineCampaigns')).id;
      const parts=CLOUD.splitPayload(payload);
      const meta={name:title,ownerId:auth.currentUser.uid,editors:[],viewers:[],revision:1,partCount:parts.length};
      const batch=D.writeBatch(db);
      batch.set(root(id),{...meta,updatedAt:D.serverTimestamp()});
      parts.forEach((value,index)=>batch.set(part(id,index),{index,revision:1,payload:value}));
      await batch.commit();
      return id;
    }
    async function write(id,expected,payload){
      checkID(id);const parts=CLOUD.splitPayload(payload);
      return D.runTransaction(db,async tx=>{
        const current=checkedMeta(await tx.get(root(id)));
        if(current.revision!==expected)throw new CLOUD.ConflictError();
        if(!CLOUD.canEdit(CLOUD.roleFor(current,auth.currentUser?.uid))){const e=Error('Your account cannot edit this campaign.');e.code='permission-denied';throw e;}
        const revision=expected+1;
        const next={...current,revision,partCount:parts.length};
        tx.update(root(id),{revision,partCount:parts.length,updatedAt:D.serverTimestamp()});
        parts.forEach((value,index)=>tx.set(part(id,index),{index,revision,payload:value}));
        for(let i=parts.length;i<current.partCount;i++)tx.delete(part(id,i));
        return next;
      });
    }
    async function membership(id,uid,role){
      checkID(id);checkID(uid);
      if(!['editor','viewer','remove'].includes(role))throw Error('Invalid campaign role.');
      return D.runTransaction(db,async tx=>{
        const m=checkedMeta(await tx.get(root(id)));
        if(m.ownerId!==auth.currentUser?.uid)throw Error('Only the GM may manage access.');
        if(uid===m.ownerId)throw Error('The GM cannot be removed or reassigned.');
        const editors=m.editors.filter(x=>x!==uid),viewers=m.viewers.filter(x=>x!==uid);
        if(role==='editor')editors.push(uid);
        if(role==='viewer')viewers.push(uid);
        if(editors.length+viewers.length>50)throw Error('This campaign supports up to 50 invited accounts.');
        tx.update(root(id),{editors,viewers,updatedAt:D.serverTimestamp()});
        return {...m,editors,viewers};
      });
    }
    async function diagnose(campaignId=''){
      const account=auth.currentUser;if(!account)throw Error('Sign in before running the connection test.');
      const steps=[];let ref=null,created=false;
      const fail=(step,error)=>{const e=Error(step+' failed: '+(error?.message||'Unknown Firebase error.'));e.code=error?.code||'redline/diagnostic';e.step=step;throw e;};
      try{await A.getIdToken(account,true);steps.push('Authentication token refreshed');}
      catch(error){fail('Authentication',error);}
      try{
        // A temporary document belongs only to this signed-in account; never touch a campaign.
        ref=D.doc(D.collection(db,'redlineDiagnostics',account.uid,'checks'));
        const nonce=ref.id;
        await D.runTransaction(db,async tx=>{
          const before=await tx.get(ref);
          if(before.exists())throw Error('Diagnostic ID collision. Try again.');
          tx.set(ref,{nonce,checkedAt:D.serverTimestamp()});
        });
        created=true;steps.push('Firestore write');
        const readback=await D.getDocFromServer(ref);
        if(!readback.exists()||readback.data().nonce!==nonce)throw Error('Test document could not be read back.');
        steps.push('Firestore server read');
      }catch(error){
        if(created)try{await D.runTransaction(db,async tx=>{tx.delete(ref);});}catch{}
        fail('Firestore write/read',error);
      }
      try{await D.runTransaction(db,async tx=>{tx.delete(ref);});steps.push('Test document removed');}
      catch(error){fail('Test document cleanup',error);}
      if(campaignId){
        try{await read(campaignId);steps.push('Shared campaign read');}
        catch(error){fail('Campaign access',error);}
      }
      return steps;
    }
    return {
      authState:fn=>A.onAuthStateChanged(auth,fn),
      signIn:(email,password)=>A.signInWithEmailAndPassword(auth,email,password),
      register:(email,password)=>A.createUserWithEmailAndPassword(auth,email,password),
      resetPassword:email=>A.sendPasswordResetEmail(auth,email),
      signOut:()=>A.signOut(auth),
      read,create,write,membership,diagnose,
      watch:(id,notice,error)=>D.onSnapshot(root(id),{includeMetadataChanges:true},snap=>{
        if(!snap.metadata.fromCache&&!snap.metadata.hasPendingWrites)notice(snap.exists()?snap.data():null);
      },error)
    };
  }
  window.RedlineFirebase={load};
})();
;

/* ================ 4. CHARACTER, REWARD AND SLOT ENGINE ================ */
/* Redline's data model. No browser or framework dependencies. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RedlineCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const VERSION = 3;
  const MAX = 1_000_000_000;
  const ALL = 'all';
  const RARITIES = Object.freeze(['Unrated', 'Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythical', 'Divine']);
  const newId = () => globalThis.crypto?.randomUUID?.() ??
    ('id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
  function assert(ok, message) { if (!ok) throw new Error(message); }
  function clean(value, label, max = 120, optional = false) {
    assert(typeof value === 'string', label + ' must be text.');
    const text = value.trim();
    assert(optional || text.length, label + ' is required.');
    assert(text.length <= max, label + ' must be at most ' + max + ' characters.');
    return text;
  }
  function number(value, label, min = 0, max = MAX) {
    assert(Number.isSafeInteger(value) && value >= min && value <= max,
      label + ' must be a whole number between ' + min + ' and ' + max + '.');
    return value;
  }
  function rarity(value) {
    const result = value ?? 'Unrated';
    assert(RARITIES.includes(result), 'Invalid rarity.');
    return result;
  }
  function portrait(value) {
    const result = value ?? '';
    assert(typeof result === 'string' && result.length <= 350000 &&
      (!result || /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(result)), 'Invalid portrait. Upload a JPEG, PNG or WebP to create a compressed portrait.');
    return result;
  }
  function uid(value) { return clean(value, 'ID', 100); }
  const BASE_LISTS = Object.freeze(['Abilities','Traits','Items']);
  function starterPools() { return BASE_LISTS.map(name=>({id:newId(),name,entries:[]})); }
  function newWheel() { return { rarity: ALL, order: [], last: null }; }
  function newState() {
    return { version:VERSION, defaultThreshold:5, characters:[], pendingPools:[],
      wheel:{ character:'', duration:4 } };
  }
  function getCharacter(state, id) { const result = state.characters.find(c => c.id === id); assert(result, 'Character not found.'); return result; }
  function selectedCharacter(state) { return state.characters.find(c=>c.id===state.wheel.character); }
  function getPool(state, characterId, poolId) {
    const pool=getCharacter(state,characterId).pools.find(p=>p.id===poolId);
    assert(pool,'List not found for this character.');return pool;
  }
  function entriesFor(state, characterId=state.wheel.character, poolId=ALL) {
    const c=state.characters.find(c=>c.id===characterId);
    if(!c)return [];
    return c.pools.flatMap(p=>(poolId===ALL||poolId===p.id)?p.entries.map(e=>({...e,poolId:p.id,poolName:p.name})):[]);
  }
  function activeEntries(state, characterId=state.wheel.character) {
    const c=state.characters.find(c=>c.id===characterId);
    if(!c)return [];
    return entriesFor(state,characterId).filter(e=>c.wheel.rarity===ALL||e.rarity===c.wheel.rarity);
  }
  function reconcileCharacterWheel(state,c) {
    if(c.wheel.rarity!==ALL&&!RARITIES.includes(c.wheel.rarity))c.wheel.rarity=ALL;
    const ids=activeEntries(state,c.id).map(e=>e.id), allowed=new Set(ids);
    const kept=[...new Set(c.wheel.order)].filter(id=>allowed.has(id)), used=new Set(kept);
    c.wheel.order=[...kept,...ids.filter(id=>!used.has(id))];
  }
  function reconcileWheel(state) {
    if(state.wheel.character&&!selectedCharacter(state))state.wheel.character=state.characters[0]?.id??'';
    for(const c of state.characters)reconcileCharacterWheel(state,c);
    return state;
  }
  function selectCharacter(state,id) {
    if(id)getCharacter(state,id);
    state.wheel.character=id;
    reconcileWheel(state);
  }
  function wheelSettings(state,characterId=state.wheel.character) {
    return state.characters.find(c=>c.id===characterId)?.wheel??newWheel();
  }
  function wheelEntries(state,characterId=state.wheel.character) {
    const c=state.characters.find(c=>c.id===characterId);
    if(!c)return [];
    reconcileCharacterWheel(state,c);
    const lookup=new Map(activeEntries(state,characterId).map(e=>[e.id,e]));
    return c.wheel.order.map(id=>lookup.get(id)).filter(Boolean);
  }
  function selectRarity(state,value,characterId=state.wheel.character) {
    const c=getCharacter(state,characterId);
    assert(value===ALL||RARITIES.includes(value),'Invalid rarity filter.');
    if(c.wheel.rarity!==value){c.wheel.rarity=value;c.wheel.order=[];}
    reconcileCharacterWheel(state,c);
  }
  function random() {
    if (globalThis.crypto?.getRandomValues) {
      const buffer = new Uint32Array(2);
      globalThis.crypto.getRandomValues(buffer);
      return ((buffer[0] >>> 5) * 67108864 + (buffer[1] >>> 6)) / 9007199254740992;
    }
    return Math.random();
  }
  function randomIndex(length, rng = random) {
    assert(length > 0, 'Add at least one entry to the wheel.');
    const n = rng();
    assert(Number.isFinite(n) && n >= 0 && n < 1, 'Invalid random value.');
    return Math.floor(n * length);
  }
  function shuffleWheel(state,rng=random,characterId=state.wheel.character) {
    const c=getCharacter(state,characterId);
    const ids=wheelEntries(state,characterId).map(e=>e.id);
    for(let i=ids.length-1;i>0;i--){
      const j=randomIndex(i+1,rng);
      [ids[i],ids[j]]=[ids[j],ids[i]];
    }
    c.wheel.order=ids;
    return ids;
  }
  function addPool(state,characterId,name) {
    const c=getCharacter(state,characterId);
    const pool={id:newId(),name:clean(name,'List name',80),entries:[]};
    c.pools.push(pool);reconcileCharacterWheel(state,c);return pool;
  }
  function deletePool(state,characterId,id) {
    const c=getCharacter(state,characterId);
    getPool(state,characterId,id);
    c.pools=c.pools.filter(p=>p.id!==id);
    reconcileCharacterWheel(state,c);
  }
  function upsertEntry(state,characterId,poolId,data,entryId='') {
    const c=getCharacter(state,characterId),p=getPool(state,characterId,poolId);
    const fields={name:clean(data.name,'Reward name'),source:clean(data.source,'Origin',160),
      notes:clean(data.notes??'','Notes',1000,true),rarity:rarity(data.rarity)};
    if(entryId){
      const e=p.entries.find(x=>x.id===entryId);
      assert(e,'Entry not found.');Object.assign(e,fields);reconcileCharacterWheel(state,c);return e;
    }
    const e={id:newId(),...fields};p.entries.push(e);reconcileCharacterWheel(state,c);return e;
  }
  function deleteEntry(state,characterId,poolId,entryId) {
    const c=getCharacter(state,characterId),p=getPool(state,characterId,poolId);
    assert(p.entries.some(e=>e.id===entryId),'Entry not found.');
    p.entries=p.entries.filter(e=>e.id!==entryId);reconcileCharacterWheel(state,c);
  }
  function addCharacter(state,data) {
    const c={id:newId(),name:clean(data.name,'Character name'),owner:clean(data.owner,'Owner name'),
      notes:clean(data.notes??'','Character notes',4000,true),portrait:portrait(data.portrait),
      threshold:number(data.threshold??state.defaultThreshold,'Shard threshold',1),
      shards:0,tickets:number(data.tickets??0,'Tickets'),rewards:[],
      pools:state.pendingPools.length?state.pendingPools:starterPools(),wheel:newWheel()};
    state.pendingPools=[];
    state.characters.push(c);
    if(!state.wheel.character)state.wheel.character=c.id;
    reconcileCharacterWheel(state,c);
    return c;
  }
  function updateCharacter(c, data) {
    const fields = { name: clean(data.name, 'Character name'), owner: clean(data.owner, 'Owner name'),
      notes: clean(data.notes ?? c.notes, 'Character notes', 4000, true), portrait: portrait(data.portrait ?? c.portrait) };
    Object.assign(c, fields);
  }
  function setPortrait(c, value) { c.portrait = portrait(value); }
  function deleteCharacter(state, id) {
    getCharacter(state,id);state.characters=state.characters.filter(c=>c.id!==id);reconcileWheel(state);
  }
  function convertShards(c, amount = c.shards, threshold = c.threshold) {
    number(amount, 'Shards'); number(threshold, 'Shard threshold', 1);
    const earned = Math.floor(amount / threshold);
    number(c.tickets + earned, 'Tickets');
    c.threshold = threshold; c.shards = amount % threshold; c.tickets += earned;
    return earned;
  }
  function adjustShards(c, delta) {
    number(delta, 'Shard adjustment', -MAX, MAX);
    return convertShards(c, Math.max(0, c.shards + delta));
  }
  function setThreshold(c, threshold) { return convertShards(c, c.shards, threshold); }
  function adjustTickets(c, delta) {
    number(delta, 'Ticket adjustment', -MAX, MAX);
    c.tickets = number(Math.max(0, c.tickets + delta), 'Tickets'); return c.tickets;
  }
  function rollCount(c) { return c.rewards.length; }
  function slotCapacity(c) { return 1 + Math.floor(rollCount(c) / 5); }
  function equippedCount(c) { return c.rewards.filter(x => x.equipped).length; }
  function toggleEquip(c, rewardId) {
    const r = c.rewards.find(x => x.id === rewardId);
    assert(r, 'Reward not found.');
    if (!r.equipped) assert(equippedCount(c) < slotCapacity(c), 'No free slots. Unequip another reward first.');
    r.equipped = !r.equipped;
    return r.equipped;
  }
  function spin(state,{characterId=state.wheel.character,preview=false,rng=random}={}) {
    // Resolve entries and recipient from the same immutable character ID.
    const c=getCharacter(state,characterId);
    const entries=wheelEntries(state,c.id);
    assert(entries.length,'Add at least one eligible entry to this character’s wheel.');
    if(!preview)assert(c.tickets>=1,'Not enough tickets.');
    const index=randomIndex(entries.length,rng),entry=entries[index];
    const result={id:newId(),name:entry.name,source:entry.source,notes:entry.notes,rarity:entry.rarity,
      poolName:entry.poolName,entryId:entry.id,characterId:c.id,characterName:c.name,preview:!!preview,
      at:new Date().toISOString(),rollNumber:0,equipped:false,slotUnlocked:false};
    if(!preview){
      const oldCapacity=slotCapacity(c);
      c.tickets--;
      result.rollNumber=c.rewards.length+1;
      c.rewards.push({id:result.id,name:result.name,source:result.source,notes:result.notes,rarity:result.rarity,
        poolName:result.poolName,entryId:result.entryId,at:result.at,equipped:false});
      result.slotUnlocked=slotCapacity(c)>oldCapacity;
      if(equippedCount(c)<slotCapacity(c)){c.rewards[c.rewards.length-1].equipped=true;result.equipped=true;}
    }
    c.wheel.last=result;
    return {index,result};
  }
  function validateState(input) {
    assert(input&&typeof input==='object'&&[1,2,VERSION].includes(input.version),'Unsupported or invalid backup version.');
    assert(Array.isArray(input.characters),'Backup is missing characters.');
    const legacy=input.version!==VERSION;
    const seen=new Set();
    function uniqueId(raw){const id=uid(raw);assert(id!==ALL&&!seen.has(id),'Duplicate or reserved ID in backup.');seen.add(id);return id;}
    function parsePools(pools){
      assert(Array.isArray(pools),'Invalid reward lists.');
      return pools.map(p=>{
        assert(p&&Array.isArray(p.entries),'Invalid list.');
        return {id:uniqueId(p.id),name:clean(p.name,'List name',80),entries:p.entries.map(e=>({
          id:uniqueId(e.id),name:clean(e.name,'Reward name'),source:clean(e.source,'Origin',160),
          notes:clean(e.notes??'','Notes',1000,true),rarity:rarity(e.rarity)
        }))};
      });
    }
    function parseLast(raw,c,mapping=new Map()){
      if(!raw)return null;
      try{
        const r=raw;
        assert(validDate(r.at)&&r.characterId===c.id,'Result belongs to another character.');
        const isPreview=r.preview===true;
        if(!isPreview)assert(c.rewards.some(reward=>reward.id===r.id),'Result not found.');
        return {id:uid(r.id),entryId:mapping.get(r.entryId)??uid(r.entryId),name:clean(r.name,'Result name'),
          source:clean(r.source,'Origin',160),notes:clean(r.notes??'','Notes',1000,true),rarity:rarity(r.rarity),
          poolName:clean(r.poolName,'List name',80),characterId:c.id,characterName:clean(r.characterName??c.name,'Character name',120,true),
          preview:isPreview,at:r.at,rollNumber:number(r.rollNumber,'Roll number'),equipped:r.equipped===true,slotUnlocked:r.slotUnlocked===true};
      }catch{return null;}
    }
    const oldPools=legacy?parsePools(input.pools):[];
    function cloneLegacyPools(){
      const mapping=new Map();
      const pools=oldPools.map(p=>({id:newId(),name:p.name,entries:p.entries.map(e=>{
        const id=newId();mapping.set(e.id,id);return {...e,id};
      })}));
      for(const name of BASE_LISTS)if(!pools.some(p=>p.name.toLowerCase()===name.toLowerCase()))pools.push({id:newId(),name,entries:[]});
      return {pools,mapping};
    }
    const state={version:VERSION,defaultThreshold:number(input.defaultThreshold,'Default threshold',1),
      characters:[],pendingPools:legacy?[]:parsePools(input.pendingPools??[]),wheel:{character:'',duration:4}};
    for(const raw of input.characters){
      assert(raw&&Array.isArray(raw.rewards),'Invalid character.');
      const threshold=number(raw.threshold,'Shard threshold',1);
      const copied=legacy?cloneLegacyPools():{pools:parsePools(raw.pools),mapping:new Map()};
      const c={id:uniqueId(raw.id),name:clean(raw.name,'Character name'),owner:clean(raw.owner,'Owner name'),
        notes:clean(raw.notes??'','Character notes',4000,true),portrait:portrait(raw.portrait),threshold,
        shards:number(raw.shards,'Shards',0,threshold-1),tickets:number(raw.tickets,'Tickets'),
        rewards:raw.rewards.map(r=>{
          assert(r&&typeof r.equipped==='boolean'&&validDate(r.at),'Invalid acquired reward.');
          return {id:uniqueId(r.id),entryId:copied.mapping.get(r.entryId)??uid(r.entryId),name:clean(r.name,'Reward name'),
            source:clean(r.source,'Origin',160),notes:clean(r.notes??'','Notes',1000,true),rarity:rarity(r.rarity),
            poolName:clean(r.poolName,'List name',80),at:r.at,equipped:r.equipped};
        }),pools:copied.pools,wheel:newWheel()};
      assert(equippedCount(c)<=slotCapacity(c),'Character has more equipped rewards than slots.');
      const w=legacy?(input.wheel?.character===c.id?input.wheel:{}):raw.wheel;
      if(w&&typeof w==='object'){
        c.wheel.rarity=RARITIES.includes(w.rarity)?w.rarity:ALL;
        c.wheel.order=Array.isArray(w.order)?w.order.filter(x=>typeof x==='string').map(x=>copied.mapping.get(x)??x):[];
        c.wheel.last=parseLast(w.last,c,copied.mapping);
      }
      // Preserve the last previously awarded result for a legacy character if it was not the selected one.
      if(legacy&&!c.wheel.last)c.wheel.last=parseLast(input.wheel?.last,c,copied.mapping);
      state.characters.push(c);
    }
    if(legacy&&!state.characters.length)state.pendingPools=cloneLegacyPools().pools;
    assert(!state.characters.length||!state.pendingPools.length,'Invalid pending legacy lists.');
    const globalWheel=input.wheel;
    if(globalWheel&&typeof globalWheel==='object'){
      state.wheel.character=typeof globalWheel.character==='string'?globalWheel.character:'';
      state.wheel.duration=[0,2,4,6].includes(globalWheel.duration)?globalWheel.duration:4;
    }
    if(legacy&&!state.wheel.character)state.wheel.character=state.characters[0]?.id??'';
    return reconcileWheel(state);
  }
  function validDate(value) { return typeof value === 'string' && !Number.isNaN(Date.parse(value)); }
  return { VERSION, MAX, ALL, RARITIES, rarity, newId, newState, clean, number, getPool, getCharacter, selectedCharacter, selectCharacter, entriesFor, activeEntries, reconcileWheel,
    wheelEntries, wheelSettings, selectRarity, random, shuffleWheel, addPool, deletePool, upsertEntry, deleteEntry, addCharacter, updateCharacter, setPortrait,
    deleteCharacter, adjustShards, setThreshold, adjustTickets, rollCount, slotCapacity, equippedCount, toggleEquip, spin, validateState };
});
;

/* ================ 5. CLOUD ACCOUNT AND CAMPAIGN INTERFACE ================ */
/* Authentication, shared campaign membership, and local-draft recovery UI. */
(function(){
  'use strict';
  function mount(adapter){
    const C=window.RedlineCore,Cloud=window.RedlineCloud;
    const dialog=document.querySelector('#cloud-dialog'),content=document.querySelector('#cloud-content');
    if(!dialog||!content||!Cloud||!window.RedlineFirebase)return null;
    const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    let backend=null,user=null,session=null,guest=null,initializing=null,busy=false,error='',authKnown=false,diagnostic=null;
    const KEY='redline.v4.cloud.';
    const get=key=>{try{return localStorage.getItem(KEY+key);}catch{return null;}};
    const set=(key,value)=>{try{localStorage.setItem(KEY+key,value);return true;}catch{return false;}};
    const remove=key=>{try{localStorage.removeItem(KEY+key);}catch{}};
    const safeJSON=value=>{try{return JSON.parse(value);}catch{return null;}};
    const prefsKey=(uid,cid)=>'prefs.'+uid+'.'+cid;
    const draftKey=(uid,cid)=>'draft.'+uid+'.'+cid;
    const lastKey=uid=>'last.'+uid;
    const phaseLabel=phase=>({connecting:'Connecting',synced:'Cloud synced',pending:'Pending sync',saving:'Saving…',offline:'Offline draft',conflict:'Conflict — paused',revoked:'Access changed'}[phase]||'Cloud');
    const payload=state=>Cloud.canonicalPayload(state);
    function reportError(err){
      if(err?.step&&err?.code==='permission-denied')return err.step+' was denied. Publish the updated firestore.rules from Firebase-Setup, then retry. If testing a campaign, confirm the GM invited your account.';
      if(err?.code==='auth/unauthorized-domain')return 'This domain is not authorized. Add '+(location.hostname||'your website hostname')+' in Firebase Authentication → Settings → Authorized domains.';
      if(err?.code==='auth/too-many-requests')return 'Firebase temporarily limited authentication requests. Wait before trying again.';
      if(err?.code==='auth/weak-password')return 'Choose a password that satisfies the Firebase password policy.';
      if(err?.code==='auth/invalid-email')return 'Enter a valid email address.';
      if(err?.code==='auth/operation-not-allowed')return 'Enable Email/Password in Firebase Authentication first.';
      if(err?.code==='auth/invalid-api-key')return 'Firebase rejected the API key. Verify the Firebase configuration in section 1 of app.js against your project settings.';
      if(err?.code==='auth/invalid-credential'||err?.code==='auth/wrong-password')return 'Email or password is incorrect.';
      if(err?.code==='auth/email-already-in-use')return 'This email already has an account. Sign in instead.';
      if(err?.code==='permission-denied')return 'Access denied. Ask the GM to invite your exact account ID, or check that the supplied Firestore rules have been published.';
      if(err?.code==='unavailable'||err?.code==='auth/network-request-failed')return 'Firebase is unavailable. Check your internet connection and try again.';
      return err?.message||'Cloud operation failed.';
    }
    function status(){
      const btn=document.querySelector('#cloud-button'),label=document.querySelector('#cloud-button-label');
      if(label)label.textContent=session?phaseLabel(session.phase):user?'Cloud ready':'Cloud';
      if(btn){btn.classList.toggle('connected',session?.phase==='synced');btn.classList.toggle('attention',!!session&&['offline','conflict','revoked'].includes(session.phase));}
      adapter.status?.();
      if(dialog.open){
        const el=document.querySelector('#cloud-live-status');
        if(el&&session)el.textContent=phaseLabel(session.phase)+(session.message?' — '+session.message:'');
        // Update membership/role and available actions without overwriting a form being typed in.
        if(!document.activeElement?.matches?.('#cloud-dialog input:not([readonly]), #cloud-dialog select'))render();
      }
    }
    function applyRemote(data,first=false,uid=user?.uid,cid=session?.id){
      const next=C.validateState(JSON.parse(data));
      const prev=first?safeJSON(get(prefsKey(uid,cid))):adapter.getState().wheel;
      if(prev){
        if(next.characters.some(c=>c.id===prev.character))next.wheel.character=prev.character;
        if([0,2,4,6].includes(prev.duration))next.wheel.duration=prev.duration;
      }
      if(!next.wheel.character)next.wheel.character=next.characters[0]?.id??'';
      adapter.applyState(next);
    }
    async function connect(id){
      if(!user||!backend)throw Error('Sign in before connecting to a campaign.');
      if(!Cloud.validID(id))throw Error('Paste a valid campaign ID.');
      if(session)throw Error('Disconnect from the current campaign first.');
      const uid=user.uid;
      guest=JSON.parse(JSON.stringify(adapter.getState()));
      let first=true;
      const candidate=new Cloud.Session({
        backend,id,uid,
        apply:data=>{if(session!==candidate)return;applyRemote(data,first,uid,id);first=false;},
        status:()=>{if(session===candidate)status();},
        readDraft:()=>safeJSON(get(draftKey(uid,id))),
        writeDraft:draft=>{if(!set(draftKey(uid,id),JSON.stringify(draft)))adapter.toast('Local draft storage is full; export a backup before leaving.',true);},
        clearDraft:()=>remove(draftKey(uid,id))
      });
      session=candidate;status();
      try{
        await candidate.connect();
        if(session!==candidate)return;
        set(lastKey(uid),id);
        adapter.toast('Connected to '+candidate.meta.name+'.');
      }catch(err){
        if(session===candidate){
          // Do not call disconnect/cache on an uninitialized session: it might erase a preexisting draft.
          candidate.disposed=true;candidate.stop?.();session=null;
          if(guest)adapter.applyState(guest);guest=null;
        }
        throw err;
      }finally{status();}
    }
    function disconnect({forget=true}={}){
      if(!session)return;
      const old=session;old.disconnect();session=null;
      if(forget)remove(lastKey(old.uid));
      if(guest){adapter.applyState(guest);guest=null;}
      status();
    }
    async function initialize(){
      if(backend)return backend;
      if(initializing)return initializing;
      initializing=window.RedlineFirebase.load().then(b=>{
        backend=b;
        b.authState(async account=>{
          const previous=user?.uid;
          if(session&&session.uid!==account?.uid)disconnect({forget:false});
          user=account;if(previous!==account?.uid)diagnostic=null;authKnown=true;error='';status();if(dialog.open)render();
          if(account&&previous!==account.uid&&!session){
            const remembered=get(lastKey(account.uid));
            if(remembered){
              try{await connect(remembered);}
              catch(err){error=reportError(err);adapter.toast(error,true);}
              status();if(dialog.open)render();
            }
          }
        });
        return b;
      }).catch(err=>{error=reportError(err);throw err;}).finally(()=>{initializing=null;status();if(dialog.open)render();});
      return initializing;
    }
    function button(text,action,style='secondary',extra=''){
      return '<button type="button" class="button '+style+'" data-cloud-action="'+action+'" '+extra+(busy?' disabled':'')+'>'+text+'</button>';
    }
    function infoField(label,value,action){
      return '<div class="cloud-code"><label class="field"><span>'+label+'</span><input readonly value="'+esc(value)+'"></label>'+button('Copy',action,'secondary compact')+'</div>';
    }
    function render(){
      if(!dialog.open)return;
      let body='';
      if(/^file:$/.test(location.protocol)){
        body='<div class="cloud-alert"><strong>Open REDLINE through a local server or GitHub Pages.</strong><p>Local mode still works from this HTML file. Cloud sign-in requires HTTP or HTTPS.</p><code>python -m http.server 8000</code><p>Then open http://localhost:8000.</p></div>';
      }else if(!backend||!authKnown){
        body='<p class="dialog-copy">'+(error?'Firebase is not connected. Your local campaign remains available.':'Connecting to Firebase…')+'</p>'+button('Retry connection','retry-init','secondary');
      }else if(!user){
        body='<p class="dialog-copy">Sign in to create a campaign as GM or join a campaign you have been invited to.</p><form data-cloud-form="auth"><label class="field"><span>Email</span><input name="email" type="email" required autocomplete="email"></label><label class="field"><span>Password</span><input name="password" type="password" minlength="6" required autocomplete="current-password"></label><div class="cloud-form-actions"><button class="button primary" type="submit" value="signin"'+(busy?' disabled':'')+'>Sign in</button><button class="button secondary" type="submit" value="register"'+(busy?' disabled':'')+'>Create account</button></div>'+button('Reset password','reset-password','subtle compact')+'</form>';
      }else{
        body='<div class="cloud-account"><span class="cloud-indicator connected"></span><div class="min-0"><strong>'+esc(user.email??'Signed-in account')+'</strong><span>Firebase account</span></div>'+button('Sign out','signout','subtle compact')+'</div>'+infoField('Your account ID (give this to your GM)',user.uid,'copy-uid');
        if(!session){
          body+='<div class="cloud-block"><h3>Join a shared campaign</h3><p class="help">Your GM first needs to invite your account ID. Joining leaves your local campaign intact.</p><form data-cloud-form="join"><label class="field"><span>Campaign ID</span><input name="campaign" required maxlength="128" placeholder="Paste campaign ID"></label><button class="button primary full" type="submit"'+(busy?' disabled':'')+'>Join campaign</button></form></div>'+
          '<div class="cloud-block"><h3>Create a campaign (GM)</h3><p class="help">Creates a shared cloud campaign using the current local data. You control access.</p><form data-cloud-form="create"><label class="field"><span>Campaign name</span><input name="name" required maxlength="80" placeholder="My campaign"></label><button class="button secondary full" type="submit"'+(busy?' disabled':'')+'>Create shared campaign</button></form></div>';
        }else if(!session.meta){
          body+='<p class="dialog-copy">Connecting to the selected campaign…</p>';
        }else{
          const role=session.role;
          body+='<div class="cloud-campaign"><div><h3>'+esc(session.meta.name)+'</h3><span class="cloud-role">'+(role==='gm'?'GM / Owner':role==='editor'?'Player · Collaborator':role==='viewer'?'Player · Viewer':'Access removed')+'</span></div><p id="cloud-live-status" role="status">'+esc(phaseLabel(session.phase))+(session.message?' — '+esc(session.message):'')+'</p><p class="help">Cloud revision '+session.revision+'</p></div>'+
            infoField('Campaign ID',session.id,'copy-campaign')+
            '<div class="cloud-form-actions">'+button('Retry sync','retry-sync','secondary compact','')+button('Reload cloud','reload','secondary compact')+button('Disconnect','disconnect','subtle compact')+'</div>'+
            (session.pending!==null?'<div class="cloud-alert"><strong>Unsynced local draft</strong><p>Export your campaign before discarding this draft. A conflicting cloud edit is never overwritten automatically.</p>'+button('Export draft','export-draft','secondary compact')+'</div>':'');
          if(role==='gm'){
            const members=[...session.meta.editors.map(uid=>({uid,role:'Editor'})),...session.meta.viewers.map(uid=>({uid,role:'Viewer'}))];
            body+='<div class="cloud-block"><h3>Manage player access</h3><p class="help">Ask a player to sign in and send you their account ID. Collaborators can edit all character sheets, manage reward lists, and roll. Only you can manage invitations. Viewer access is optional.</p><form data-cloud-form="invite"><label class="field"><span>Account ID</span><input name="uid" required maxlength="128" placeholder="Paste player account ID"></label><label class="field"><span>Role</span><select name="role"><option value="editor">Collaborator (edit and roll)</option><option value="viewer">Viewer (read only)</option></select></label><button type="submit" class="button primary full"'+(busy?' disabled':'')+'>Add or update access</button></form><div class="member-list">'+(members.length?members.map(m=>'<div class="member-row"><div class="min-0"><strong>'+esc(m.role)+'</strong><span>'+esc(m.uid)+'</span></div>'+button('Remove','remove-member','danger-text compact','data-uid="'+esc(m.uid)+'"')+'</div>').join(''):'<p class="help">No invited players yet.</p>')+'</div></div>';
          }else if(role==='viewer')body+='<p class="cloud-alert">You can browse all character sheets and reward lists. Only the GM and editors can make changes.</p>';
        }
      }
      if(/^https?:$/.test(location.protocol)){
        body+='<div class="cloud-block"><h3>Connection check</h3><p class="help">Project: <strong>'+esc(window.REDLINE_FIREBASE_CONFIG.projectId)+'</strong>. For GitHub Pages, add the hostname below to Firebase Authentication → Settings → Authorized domains.</p>'+infoField('Website hostname',location.hostname,'copy-host')+
          (user?'<p class="help">Verifies your sign-in and creates, reads and removes a temporary test document. Campaign data is not changed.</p>'+button(busy?'Please wait…':'Test Firebase connection','diagnose','secondary full')+(diagnostic?'<div class="cloud-check" role="status"><strong>Connection test passed</strong><ul>'+diagnostic.map(x=>'<li>✓ '+esc(x)+'</li>').join('')+'</ul></div>':''):'<p class="help">Sign in to run the database connection test.</p>')+'</div>';
      }
      content.innerHTML='<div class="dialog-head"><h2 id="cloud-title">Firebase Cloud</h2><button class="icon-button" data-cloud-action="close" aria-label="Close dialog">×</button></div><div class="cloud-dialog-body">'+(error?'<p class="cloud-error" role="alert">'+esc(error)+'</p>':'')+body+'</div>';
    }
    async function operate(fn){
      if(busy)return;busy=true;error='';render();
      try{await fn();}catch(err){error=reportError(err);}
      finally{busy=false;render();status();}
    }
    function open(){
      if(!dialog.open)dialog.showModal();
      error='';render();
      if(!backend)initialize().catch(()=>{});
    }
    async function copy(value){
      try{await navigator.clipboard.writeText(value);adapter.toast('Copied.');}
      catch{adapter.toast('Select and copy the ID from the field.');}
    }
    dialog.addEventListener('click',e=>{
      if(e.target===dialog){dialog.close();return;}
      const t=e.target.closest('[data-cloud-action]');if(!t||t.disabled)return;
      const action=t.dataset.cloudAction;if(action==='diagnose')diagnostic=null;
      if(action==='close'){dialog.close();return;}
      if(action==='copy-uid'){copy(user?.uid??'');return;}
      if(action==='copy-host'){copy(location.hostname);return;}
      if(action==='copy-campaign'){copy(session?.id??'');return;}
      if(action==='export-draft'){adapter.exportBackup();return;}
      // Read the email before rendering a loading state (which replaces the form).
      const resetEmail=action==='reset-password'?content.querySelector('input[name=email]')?.value:null;
      operate(async()=>{
        if(action==='retry-init'){await initialize();return;}
        if(action==='retry-sync'){await session?.retry();return;}
        if(action==='diagnose'){diagnostic=null;diagnostic=await backend.diagnose(session?.id||'');adapter.toast('Firebase connection test passed.');return;}
        if(action==='reload'){
          if(session?.working||session?.refreshing)throw Error('Wait for the current cloud operation to finish.');
          if(session?.pending!==null&&!window.confirm('Discard the unsynced draft and reload from Firebase? Export it first if you need it.'))return;
          await session?.refresh({discard:true});return;
        }
        if(action==='disconnect'||action==='signout'){
          if(session?.pending!==null&&session&&!window.confirm('Unsynced changes are retained on this device. Disconnect anyway?'))return;
          disconnect();
          if(action==='signout')await backend.signOut();
          return;
        }
        if(action==='remove-member'){
          if(!window.confirm('Remove this account’s campaign access?'))return;
          session.meta=await backend.membership(session.id,t.dataset.uid,'remove');return;
        }
        if(action==='reset-password'){
          if(!resetEmail)throw Error('Enter your account email first.');
          await backend.resetPassword(resetEmail);adapter.toast('Password reset requested. Check your inbox.');
        }
      });
    });
    dialog.addEventListener('submit',e=>{
      e.preventDefault();const form=e.target,kind=form.dataset.cloudForm;if(!kind)return;
      const values=new FormData(form),submitter=e.submitter?.value;
      operate(async()=>{
        if(kind==='auth'){
          const email=String(values.get('email')).trim(),password=String(values.get('password'));
          if(submitter==='register')await backend.register(email,password);else await backend.signIn(email,password);
        }else if(kind==='join'){await connect(String(values.get('campaign')).trim());}
        else if(kind==='create'){
          const id=await backend.create(values.get('name'),payload(adapter.getState()));
          await connect(id);
        }else if(kind==='invite'){
          session.meta=await backend.membership(session.id,String(values.get('uid')).trim(),values.get('role'));
          adapter.toast('Player access updated.');
        }
      });
    });
    function save(){
      if(!session)return false;
      set(prefsKey(session.uid,session.id),JSON.stringify(adapter.getState().wheel));
      try{session.stage(payload(adapter.getState()));}
      catch(err){adapter.toast(reportError(err),true);}
      return true;
    }
    if(/^https?:$/.test(location.protocol))initialize().catch(()=>{});
    window.addEventListener('online',()=>{if(session?.phase==='offline')session.retry();});
    window.addEventListener('beforeunload',event=>{
      if(session?.pending!==null&&session){event.preventDefault();event.returnValue='';}
    });
    return {open,save,isConnected:()=>!!session,canEdit:()=>!session||session.editable,label:()=>session?phaseLabel(session.phase):'',phase:()=>session?.phase??'local',role:()=>session?.role??''};
  }
  window.RedlineCloudUI={mount};
})();
;

/* ================ 6. RESPONSIVE WHEEL SIZING ================ */
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;else root.RedlineLayout=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  function wheelSize({width,height,header=0,heading=0,consoleHeight=0,compact=false}){
    const w=Math.max(0,Number(width)||0);
    const available=Math.max(compact?245:200,Number(height)-header-heading-consoleHeight-(compact?49:66));
    // Width is always a hard limit. Very short windows may scroll rather than squash controls.
    return Math.max(0,Math.floor(Math.min(w,compact?660:820,available)));
  }
  return {wheelSize};
});
;

/* ================ 7. MAIN APPLICATION ================ */
(function () {
  'use strict';
  const C = window.RedlineCore;
  const KEY = 'redline.roll-manager.v1';
  const page = document.querySelector('#page');
  const dialog = document.querySelector('#dialog');
  const dialogContent = document.querySelector('#dialog-content');
  const importFile = document.querySelector('#import-file');
  const portraitFile = document.querySelector('#portrait-file');
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
  const fmt = n => Number(n).toLocaleString();
  const date = value => new Date(value).toLocaleString(undefined, { dateStyle:'medium', timeStyle:'short' });
  const selected = (a, b) => a === b ? ' selected' : '';
  const disabled = yes => yes ? ' disabled' : '';
  const routes = { wheel:'Wheel', library:'Reward lists', characters:'Characters' };
  const PALETTE = ['#bb3847','#2b2d33','#d5d5d8','#7d2634','#51545b','#eeeeef','#9c2c3b','#222329'];
  const TAU = Math.PI * 2;
  let state = C.newState(), storageOK = true, saved = false;
  let activeRoute = 'wheel', detailId = '', search = '', rosterSearch = '', libraryRarity = C.ALL, rotation = 0, spinning = false;
  let frame = 0, resizeObserver = null, onDialogSubmit = null;
  const foldedGroups = new Map();
  let cloudUI=null;
  const allowedReadActions=new Set(['cloud','data','export','close-dialog','select-character','view-character','character-to-wheel','character-to-library','copy-summary','reset-position','send-pool','send-all']);
  function campaignEditable(){return !cloudUI||cloudUI.canEdit();}
  function requireEdit(){if(!campaignEditable())throw Error('This shared campaign is read-only or cloud sync is paused.');}
  function syncControls(){
    const editable=campaignEditable();
    document.querySelectorAll('[data-action]').forEach(el=>{
      if(el.tagName!=='BUTTON'||allowedReadActions.has(el.dataset.action))return;
      if(!editable&&!el.disabled){el.disabled=true;el.dataset.cloudDisabled='1';}
      else if(editable&&el.dataset.cloudDisabled==='1'){el.disabled=false;delete el.dataset.cloudDisabled;}
    });
    const filter=document.querySelector('#rarity-select');
    if(filter&&filter.tagName==='SELECT'){if(!editable&&!filter.disabled){filter.disabled=true;filter.dataset.cloudDisabled='1';}else if(editable&&filter.dataset.cloudDisabled==='1'){filter.disabled=false;delete filter.dataset.cloudDisabled;}}
    const notice=document.querySelector('#campaign-notice');
    if(notice){
      const label=cloudUI?.role?.()==='viewer'?'Read-only campaign — you can browse sheets, but only collaborators and the GM can make changes.':cloudUI?.phase?.()==='conflict'?'Cloud conflict — open Cloud to export your draft or reload the shared campaign.':cloudUI?.phase?.()==='revoked'?'Cloud access changed — open Cloud to recover your draft or reconnect.':'';
      notice.hidden=!label;notice.textContent=label;
    }
    const footer=document.querySelector('.footer span:last-child');
    if(footer)footer.textContent=cloudUI?.isConnected()?'Shared Firebase campaign':'Local campaign workspace';
  }
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) { state = C.validateState(JSON.parse(raw)); saved = true; }
  } catch (error) { storageOK = false; setTimeout(() => toast('Could not load local data. Existing storage will not be overwritten until you make a change.', true), 0); }

  function storageStatus() {
    const s = document.querySelector('#storage-state');
    s.classList.toggle('offline', !storageOK);
    s.querySelector('span:last-child').textContent = cloudUI?.isConnected()?cloudUI.label():storageOK ? (saved ? 'Saved on this device' : 'Local data') : 'Session only — export backup';
  }
  function save() {
    if(cloudUI?.save()){storageStatus();return;}
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
      storageOK = true; saved = true;
    } catch (error) {
      storageOK = false; toast('Browser storage is unavailable or full. Export a backup to keep your data.', true);
    }
    storageStatus();
  }
  function commit(message) {
    C.reconcileWheel(state); save(); render();
    if (message) toast(message);
  }
  function toast(message, error = false) {
    const t = document.createElement('div');
    t.className = 'toast' + (error ? ' error' : '');
    t.textContent = message;
    document.querySelector('#toasts').append(t);
    setTimeout(() => t.remove(), 4800);
  }
  function safe(fn) {
    try { fn(); } catch (e) { toast(e.message || 'Something went wrong.', true); }
  }
  function currentCharacter() { return C.selectedCharacter(state); }
  function pendingRewards(){return state.pendingPools.reduce((n,p)=>n+p.entries.length,0);}
  function characterOptions(value, tickets=false){return '<option value=""'+selected(value,'')+'>Select a character</option>'+state.characters.map(x=>'<option value="'+esc(x.id)+'"'+selected(x.id,value)+'>'+esc(x.name)+(tickets?' · '+fmt(x.tickets)+' T':' · '+esc(x.owner))+'</option>').join('');}
  function detailCharacter() {
    if (!state.characters.some(c => c.id === detailId)) detailId = state.characters[0]?.id ?? '';
    return state.characters.find(c => c.id === detailId);
  }
  function button(label, action, cls = 'secondary', data = '', off = false) {
    return '<button type="button" class="button '+cls+'" data-action="'+action+'" '+data+disabled(off)+'>'+label+'</button>';
  }
  function empty(title, body, action = '') {
    return '<div class="empty"><div class="empty-symbol" aria-hidden="true">+</div><h3>'+title+'</h3><p>'+body+'</p>'+action+'</div>';
  }
  function rarityClass(value) { return 'rarity-' + C.rarity(value).toLowerCase(); }
  function rarityTag(value) { return '<span class="rarity-tag '+rarityClass(value)+'">'+esc(C.rarity(value))+'</span>'; }
  function rarityOptions(value, all = false) {
    return (all ? '<option value="all"'+selected(value,C.ALL)+'>All rarities</option>' : '')+
      C.RARITIES.map(r=>'<option value="'+esc(r)+'"'+selected(value,r)+'>'+esc(r)+'</option>').join('');
  }
  function avatar(c, cls = '') {
    return '<span class="avatar '+cls+'">'+(c.portrait?'<img src="'+esc(c.portrait)+'" alt="">':esc(Array.from(c.name)[0].toUpperCase()))+'</span>';
  }
  function heading(title, description, actions = '') {
    return '<div class="page-heading"><div><h1>'+title+'</h1><p>'+description+'</p></div><div class="heading-actions">'+actions+'</div></div>';
  }
  function field(label, name, value = '', options = {}) {
    const type = options.type ?? 'text';
    return '<label class="field"><span>'+label+'</span><input name="'+esc(name)+'" type="'+type+'" value="'+esc(value)+'" '+(options.min !== undefined ? ' min="'+options.min+'"' : '')+(type === 'number' ? ' step="1" max="'+C.MAX+'"' : ' maxlength="'+(options.max ?? 120)+'"')+(options.required === false ? '' : ' required')+(options.placeholder ? ' placeholder="'+esc(options.placeholder)+'"' : '')+'></label>';
  }
  function modal(title, body, submitLabel, callback) {
    dialogContent.innerHTML = '<div class="dialog-head"><h2 id="dialog-title">'+title+'</h2><button class="icon-button" data-action="close-dialog" aria-label="Close dialog">×</button></div><form id="modal-form">'+body+'<p class="form-error" id="form-error" aria-live="polite"></p><div class="dialog-actions">'+button('Cancel','close-dialog','secondary')+(submitLabel?'<button class="button primary" type="submit">'+submitLabel+'</button>':'')+'</div></form>';
    onDialogSubmit = callback;
    if (!dialog.open) dialog.showModal();
  }
  function confirmAction(title, body, label, callback) { modal(title, '<p class="dialog-copy">'+esc(body)+'</p>', label, callback); }
  function closeDialog() { if (dialog.open) dialog.close(); onDialogSubmit = null; }
  dialog.addEventListener('close', () => { onDialogSubmit = null; });
  dialog.addEventListener('click', e => { if (e.target === dialog) closeDialog(); });
  dialog.addEventListener('submit', e => {
    e.preventDefault();
    if (!onDialogSubmit) { closeDialog(); return; }
    try { const callback = onDialogSubmit; requireEdit();callback(new FormData(e.target)); closeDialog(); }
    catch (error) { document.querySelector('#form-error').textContent = error.message; }
  });
  const n = (form, key) => {
    const raw = form.get(key);
    if (raw === null || String(raw).trim() === '') throw new Error('Enter a whole number.');
    return Number(raw);
  };

  function resultMarkup(result) {
    if (spinning) return '<div class="result-placeholder"><span class="pulse-dot"></span><strong>Spinning…</strong><span>Stay tuned for the result.</span></div>';
    if (!result) return '<div class="result-placeholder"><span class="result-dash">—</span><strong>No result yet</strong><span>Your next spin will appear here.</span></div>';
    return '<div class="result-body"><span class="result-label '+(result.preview ? 'muted' : '')+'">'+(result.preview ? 'PREVIEW • NOT AWARDED' : 'REWARD ACQUIRED')+'</span><div class="result-rarity">'+rarityTag(result.rarity)+'</div><h3>'+esc(result.name)+'</h3><p class="result-origin">'+esc(result.source)+' <span>·</span> '+esc(result.poolName)+'</p>'+(result.notes?'<p class="result-notes">'+esc(result.notes)+'</p>':'')+(result.preview?'':'<div class="result-receipt"><strong>'+esc(result.characterName)+'</strong><span>Roll '+fmt(result.rollNumber)+' · '+(result.equipped?'Equipped':'Added to collection')+'</span></div>'+(result.slotUnlocked?'<div class="unlock-banner">New equipment slot unlocked!</div>':''))+'</div>';
  }
  function renderWheel() {
    const entries = C.wheelEntries(state);
    const c = currentCharacter();
    const poolName = c?c.name+'’s personal reward lists':'No character selected';
    const settings = C.wheelSettings(state);
    const charOptions = characterOptions(state.wheel.character,true);
    const poolButtons = (c?.pools??[]).map(p=>'<div class="source-option"><span>'+esc(p.name)+'</span><span class="source-count">'+fmt(p.entries.length)+'</span></div>').join('') || '<p class="panel-empty">'+(c?'No lists yet.':'Choose a character to load their personal lists.')+'</p>';
    const wheelStatus = spinning ? 'Spinning' : entries.length ? 'Ready to spin' : 'No eligible rewards';
    const wheelHeader='<div class="wheel-heading"><div class="wheel-title"><h1>Reward wheel</h1><p>'+esc(poolName)+' <span class="sep">/</span> '+(settings.rarity===C.ALL?'All rarities':esc(settings.rarity))+'</p></div><label class="field wheel-character-field"><span>Rolling for</span><select id="character-select"'+disabled(spinning)+'>'+charOptions+'</select></label></div>';
    page.innerHTML = '<div class="wheel-page">'+wheelHeader+
      '<div class="wheel-layout-v2">'+
      '<aside class="wheel-left"><section class="panel source-panel"><div class="panel-head"><div><h2>Reward pool</h2><p>Selected character only</p></div></div><div class="source-list">'+poolButtons+'</div><div class="side-footer"><a class="text-link" href="#library">Manage reward lists ↗</a></div></section>'+
      '<section class="panel controls filter-panel"><div class="panel-head"><h2>Spin settings</h2></div><label class="field"><span>Rarity filter</span><select id="rarity-select"'+disabled(spinning||!c)+'>'+rarityOptions(settings.rarity,true)+'</select></label>'+
      '<label class="field"><span>Animation duration</span><select id="duration-select"'+disabled(spinning)+'>'+[0,2,4,6].map(s=>'<option value="'+s+'"'+selected(state.wheel.duration,s)+'>'+(s===0?'Instant':s+' seconds')+'</option>').join('')+'</select></label>'+
      '<div class="inline-actions">'+button('↻ Shuffle','shuffle','secondary compact','',spinning||entries.length<2)+button('Reset position','reset-position','subtle compact','',spinning)+'</div><p class="help">Every eligible entry has an equal chance.</p></section></aside>'+
      '<section class="wheel-center" aria-label="Spinning wheel"><div class="wheel-stage"><div class="wheel-assembly '+(spinning?'is-spinning':'')+'"><div class="wheel-pointer" aria-hidden="true"></div><canvas id="wheel-canvas" width="600" height="600" role="img" aria-label="'+esc('Reward wheel with '+entries.length+' entries')+'"></canvas><div class="wheel-hub" aria-hidden="true"><span>R<span class="red">.</span></span></div></div>'+
      (!entries.length?'<div class="wheel-empty-copy"><strong>'+ (c?'No rewards loaded':'Select a character') +'</strong><span>'+ (c?'Add rewards to their lists or change the filter.':'The wheel uses their personal reward lists.') +'</span></div>':'')+'</div>'+
      '<div class="wheel-console"><div class="wheel-meta"><span><span class="status-dot"></span>'+wheelStatus+'</span><span>'+fmt(entries.length)+(entries.length===1?' entry':' entries')+(entries.length?' · 1 / '+fmt(entries.length)+' chance each':'')+'</span></div>'+
      '<button class="button primary spin-button" data-action="spin"'+disabled(spinning||!entries.length||!c||c.tickets<1)+'><span>'+(spinning?'SPINNING…':'SPIN THE WHEEL')+'</span><small>'+(spinning?'Resolving reward':'Costs 1 ticket')+'</small></button>'+
      '<div class="preview-row">'+button('Free preview spin','preview','secondary','',spinning||!entries.length||!c)+'</div>'+
      (!spinning&&!c?'<p class="spin-hint">Select a character to award a paid roll.</p>':!spinning&&c&&c.tickets<1?'<p class="spin-hint">This character needs a ticket.</p>':'')+'</div></section>'+
      '<aside class="wheel-right"><section class="panel controls recipient-panel"><div class="panel-head"><h2>Character</h2></div>'+
      (c?'<div class="recipient-identity">'+avatar(c)+'<div class="min-0"><strong>'+esc(c.name)+'</strong><span>'+esc(c.owner)+'</span></div></div>'+
      '<div class="recipient-tickets"><div><span class="small muted">Available tickets</span><strong>'+fmt(c.tickets)+'</strong></div><div class="ticket-icon" aria-hidden="true">T</div></div>'+
      '<div class="recipient-meter"><div><span>Shards</span><strong>'+fmt(c.shards)+' / '+fmt(c.threshold)+'</strong></div>'+progress(c.shards,c.threshold,'Ticket shards')+'</div>'+
      '<div class="recipient-meter"><div><span>Equipped slots</span><strong>'+fmt(C.equippedCount(c))+' / '+fmt(C.slotCapacity(c))+'</strong></div>'+progress(C.equippedCount(c),C.slotCapacity(c),'Equipment slots')+'</div>'+
      '<a class="button secondary full compact" href="#characters" data-action="view-character" data-id="'+esc(c.id)+'">Open character sheet ↗</a>':'<div class="hint">Create or choose a character to spend tickets and save rewards.</div><a class="button secondary full compact" href="#characters">Manage characters ↗</a>')+'</section>'+
      '<section class="panel result-card" aria-live="polite"><div class="panel-head"><h2>Latest result</h2></div>'+resultMarkup(settings.last)+'</section></aside></div>'+
      '<div class="below-wheel"><details class="panel wheel-order"><summary class="fold-head"><span>Wheel entries</span><span class="muted small">'+entries.length+' entries</span></summary>'+
      (entries.length?'<div class="wheel-list">'+entries.map((e,i)=>'<div class="wheel-list-row"><span class="swatch" style="--swatch:'+PALETTE[i%PALETTE.length]+'"></span><span class="entry-index">'+String(i+1).padStart(2,'0')+'</span><div class="min-0"><strong>'+esc(e.name)+'</strong><span>'+esc(e.source)+'</span></div>'+rarityTag(e.rarity)+'<span class="list-type">'+esc(e.poolName)+'</span></div>').join('')+'</div>':empty('The wheel is empty','Add abilities or other rewards to a list to start spinning.','<a class="button secondary" href="#library">Open reward lists</a>'))+'</details>'+
      '<details class="panel"><summary class="fold-head"><span>Character roll history</span><span class="muted small">History</span></summary>'+recentRolls(12)+'</details></div></div>';
    const canvas = document.querySelector('#wheel-canvas');
    fitWheel();drawWheel(entries);
    if ('ResizeObserver' in window) {
      resizeObserver = new ResizeObserver(() => { if (!spinning) drawWheel(C.wheelEntries(state)); });
      resizeObserver.observe(canvas);
    }
  }
  function fitWheel(){
    const stage=document.querySelector('.wheel-stage'),canvas=document.querySelector('#wheel-canvas');
    if(!stage||!canvas||typeof stage.getBoundingClientRect!=='function')return;
    const rect=stage.getBoundingClientRect();
    const height=window.visualViewport?.height||window.innerHeight||800;
    const header=document.querySelector('.topbar')?.getBoundingClientRect().height||0;
    const heading=document.querySelector('.wheel-heading')?.getBoundingClientRect().height||0;
    const consoleHeight=document.querySelector('.wheel-console')?.getBoundingClientRect().height||120;
    const fit=window.RedlineLayout?.wheelSize({width:rect.width,height,header,heading,consoleHeight,compact:window.innerWidth<900})??Math.min(rect.width,700);
    stage.style.setProperty('--wheel-fit',fit+'px');
  }
  window.addEventListener('resize',()=>{if(activeRoute==='wheel'){fitWheel();if(!spinning)drawWheel(C.wheelEntries(state));}});
  window.visualViewport?.addEventListener('resize',()=>{if(activeRoute==='wheel')fitWheel();});
  function recentRolls(limit) {
    const c=currentCharacter();
    const rolls=(c?.rewards??[]).map((r,i)=>({...r,char:c.name,roll:i+1})).reverse();
    if (!rolls.length) return '<p class="panel-empty">No paid rolls have been recorded.</p>';
    return '<div class="recent-rolls">'+rolls.slice(0,limit).map(r=>'<div class="recent-row"><div class="min-0"><strong>'+esc(r.name)+'</strong><span>'+esc(r.char)+' · '+esc(r.source)+'</span></div><span class="roll-tag">#'+r.roll+'</span></div>').join('')+'</div>';
  }
  function drawWheel(entries) {
    const canvas = document.querySelector('#wheel-canvas');
    if (!canvas) return;
    const side = canvas.clientWidth || 500;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pixels = Math.round(side*dpr);
    if (canvas.width!==pixels || canvas.height!==pixels) { canvas.width = canvas.height = pixels; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(pixels / 600, 0, 0, pixels / 600, 0, 0);
    ctx.clearRect(0,0,600,600);
    ctx.save(); ctx.translate(300,300);
    const radius=276;
    ctx.beginPath(); ctx.arc(0,0,299,0,TAU); ctx.fillStyle='#15161a'; ctx.fill();
    ctx.beginPath(); ctx.arc(0,0,295,0,TAU); ctx.strokeStyle='#85878d'; ctx.lineWidth=1.5; ctx.stroke();
    ctx.beginPath(); ctx.arc(0,0,283,0,TAU); ctx.strokeStyle='#4b4d54'; ctx.lineWidth=2; ctx.stroke();
    for(let i=0;i<60;i++){
      const a=i*TAU/60+rotation;
      const length=i%5===0?10:4;
      ctx.beginPath();ctx.moveTo(Math.cos(a)*(291-length),Math.sin(a)*(291-length));
      ctx.lineTo(Math.cos(a)*291,Math.sin(a)*291);ctx.lineWidth=i%5===0?2:1;
      ctx.strokeStyle=i%5===0?'#aaaab1':'#5e6069';ctx.stroke();
    }
    if (!entries.length) {
      for (let i=0;i<12;i++) {
        const a=-Math.PI/2+i*TAU/12+rotation;
        ctx.beginPath();ctx.moveTo(0,0);ctx.arc(0,0,radius,a,a+TAU/12);ctx.closePath();
        ctx.fillStyle=i%2?'#292a30':'#34353c';ctx.fill();ctx.strokeStyle='#16171b';ctx.lineWidth=2;ctx.stroke();
      }
      
      ctx.restore(); return;
    }
    const arc=TAU/entries.length;
    entries.forEach((entry,i)=>{
      const start=-Math.PI/2+i*arc+rotation;
      const end=start+arc;
      ctx.beginPath();ctx.moveTo(0,0);ctx.arc(0,0,radius,start,end);ctx.closePath();
      const color=PALETTE[i%PALETTE.length];ctx.fillStyle=color;ctx.fill();
      ctx.strokeStyle='#141518';ctx.lineWidth=entries.length>80?0.65:2;ctx.stroke();
      ctx.save();ctx.rotate(start+arc/2);
      const middle=(start+arc/2)%TAU;
      const left=Math.cos(middle)<0;
      if(left)ctx.rotate(Math.PI);
      const bright = i%PALETTE.length===2||i%PALETTE.length===5;
      ctx.fillStyle=bright?'#151619':'#fff';ctx.textBaseline='middle';ctx.textAlign=left?'left':'right';
      const size=Math.max(9,Math.min(23, 390/entries.length));
      ctx.font='700 '+size+'px system-ui, sans-serif';
      if (entries.length<=60) {
        const useNumber=entries.length>20;
        let label=useNumber?String(i+1):entry.name;
        const maxWidth=radius-93;
        if (ctx.measureText(label).width>maxWidth) {
          const points=Array.from(label);while(points.length>1&&ctx.measureText(points.join('')+'…').width>maxWidth)points.pop();
          label=points.join('')+'…';
        }
        ctx.fillText(label,left?-(radius-19):radius-19,0);
      }
      ctx.restore();
    });
    ctx.beginPath();ctx.arc(0,0,radius,0,TAU);ctx.strokeStyle='#0d0e10';ctx.lineWidth=3;ctx.stroke();
    ctx.restore();
  }
  function finishSpin(result) {
    spinning=false;frame=0;render();
    toast(result.preview?'Preview: '+result.name:result.name+' awarded to '+result.characterName+(result.slotUnlocked?' · New slot unlocked!':''));
  }
  function runSpin(preview) {
    if (spinning) return;
    const entries = C.wheelEntries(state);
    const outcome = C.spin(state,{characterId:state.wheel.character,preview});
    save();
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : state.wheel.duration*1000;
    const slice=TAU/entries.length;
    const exact = -(outcome.index+0.5)*slice;
    const start = rotation;
    const delta = ((exact-start)%TAU+TAU)%TAU + TAU*Math.max(1,Math.ceil(duration/900));
    const target = start+delta;
    if (!duration) { rotation=exact;finishSpin(outcome.result);return; }
    spinning=true;render();
    const begin=performance.now();
    const animate = now => {
      const t=Math.min(1,(now-begin)/duration);
      rotation=start+(target-start)*(1-Math.pow(1-t,4));
      drawWheel(entries);
      if(t<1) frame=requestAnimationFrame(animate);
      else { rotation=exact;finishSpin(outcome.result); }
    };
    frame=requestAnimationFrame(animate);
  }
  function stopAnimation() {
    if (frame) cancelAnimationFrame(frame);
    frame=0;spinning=false;rotation=0;
  }
  function routeTo(route) {
    if (route!==activeRoute) stopAnimation();
    if (location.hash!=='#'+route) location.hash=route;
    else {activeRoute=route;render();}
  }
  function renderLibrary() {
    const c=currentCharacter();
    const total=C.entriesFor(state).length;
    const scope='<div class="panel character-scope"><div class="scope-identity">'+(c?avatar(c)+'<div class="min-0"><strong>'+esc(c.name)+'</strong><span>Owner: '+esc(c.owner)+'</span></div>':'<div><strong>Choose a character</strong><span>Reward lists belong to individual characters.</span></div>')+'</div><label class="field scope-field"><span>Editing reward lists for</span><select id="library-character-select">'+characterOptions(state.wheel.character)+'</select></label>'+(c?'<p class="scope-note">Only '+esc(c.name)+' can roll rewards from these lists.</p>':'')+'</div>';
    page.innerHTML=heading('Reward lists','Each character has a separate set of wheel entries.',c?button('+ New list','add-pool','primary','data-character="'+esc(c.id)+'"'):button('+ Add character','add-character','primary'))+scope+
      (c?'<div class="library-tools panel"><div class="search-wrap"><span aria-hidden="true">⌕</span><input id="reward-search" type="search" placeholder="Search reward, origin or notes…" aria-label="Search rewards" value="'+esc(search)+'"></div><label class="filter-label"><span>Rarity</span><select id="library-rarity">'+rarityOptions(libraryRarity,true)+'</select></label><span class="library-count">'+fmt(c.pools.length)+' lists · '+fmt(total)+' entries</span>'+button('Open personal wheel ↗','send-all','secondary','data-character="'+esc(c.id)+'"',!total)+'</div>'+
      (c.pools.length?'<div class="pool-grid">'+c.pools.map(p=>poolMarkup(p,c.id)).join('')+'</div>':empty('Create a reward list','Use lists to organize this character’s rewards.',button('+ New list','add-pool','primary','data-character="'+esc(c.id)+'"'))):
      '<section class="panel no-character">'+empty(state.characters.length?'Choose a character':'Create your first character',pendingRewards()?'Your previous shared reward entries will be assigned to your first character.':'Create a character to automatically get their own Abilities, Traits and Items lists.',state.characters.length?'':button('+ Add character','add-character','primary'))+'</section>');
  }
  function poolMarkup(p,characterId) {
    const q=search.trim().toLowerCase();
    const entries=p.entries.filter(e=>(libraryRarity===C.ALL||e.rarity===libraryRarity)&&(!q||[e.name,e.source,e.notes,e.rarity].some(v=>v.toLowerCase().includes(q))));
    const ref='data-pool="'+esc(p.id)+'" data-character="'+esc(characterId)+'"';
    return '<section class="panel pool-card"><div class="pool-top"><div><h2>'+esc(p.name)+'</h2><span class="muted small">'+fmt(p.entries.length)+' '+(p.entries.length===1?'entry':'entries')+'</span></div><div class="inline-actions">'+button('Rename','rename-pool','subtle compact',ref)+button('Delete','delete-pool','danger-text compact',ref)+'</div></div>'+
      '<div class="pool-actions">'+button('+ Add reward','add-entry','primary compact',ref)+button('Bulk add','bulk-entry','secondary compact',ref)+button('Open wheel ↗','send-pool','secondary compact',ref,!p.entries.length)+button('↻ Shuffle wheel','shuffle-pool','secondary compact',ref,!p.entries.length)+'</div>'+
      (entries.length?'<div class="entry-table"><div class="entry-table-head"><span>Reward / origin</span><span>Rarity &amp; actions</span></div>'+entries.map(e=>'<div class="entry-row '+rarityClass(e.rarity)+'"><div class="min-0"><strong>'+esc(e.name)+'</strong><div class="entry-origin">'+esc(e.source)+'</div>'+(e.notes?'<details><summary>Notes</summary><p>'+esc(e.notes)+'</p></details>':'')+'</div><div class="entry-tail">'+rarityTag(e.rarity)+'<div class="inline-actions">'+button('Edit','edit-entry','subtle compact',ref+' data-id="'+esc(e.id)+'"')+button('×','delete-entry','danger-text icon-button',ref+' data-id="'+esc(e.id)+'" aria-label="Delete '+esc(e.name)+'"')+'</div></div></div>').join('')+'</div>':
        '<div class="pool-empty"><strong>'+((q||libraryRarity!==C.ALL)&&p.entries.length?'No matching rewards':'No rewards yet')+'</strong><p>'+((q||libraryRarity!==C.ALL)&&p.entries.length?'Change the search or rarity filter.':'Add a reward and its origin to populate the wheel.')+'</p></div>')+'</section>';
  }
  function rosterMarkup(c) {
    const q=rosterSearch.trim().toLowerCase();
    const entries=state.characters.filter(x=>!q||[x.name,x.owner].some(v=>v.toLowerCase().includes(q)));
    return entries.length?entries.map(x=>'<button class="roster-item '+(x.id===c?.id?'active':'')+'" data-action="select-character" data-id="'+esc(x.id)+'" aria-pressed="'+(x.id===c?.id)+'">'+avatar(x)+'<span class="min-0"><strong>'+esc(x.name)+'</strong><span>'+esc(x.owner)+'</span></span><span class="roster-tickets">'+fmt(x.tickets)+' T</span></button>').join(''):'<p class="panel-empty">'+(q?'No matching characters.':'No characters yet.')+'</p>';
  }
  function renderCharacters() {
    const c=detailCharacter();
    const totalTickets=state.characters.reduce((sum,c)=>sum+c.tickets,0);
    const totalRolls=state.characters.reduce((sum,c)=>sum+C.rollCount(c),0);
    page.innerHTML=heading('Characters','Manage profiles, resources and collected rewards.',button('+ Add character','add-character','primary'))+
      '<div class="character-layout"><aside class="panel roster"><div class="panel-head"><div><h2>Roster</h2><p>'+fmt(state.characters.length)+' '+(state.characters.length===1?'character':'characters')+'</p></div></div><div class="roster-controls"><div class="search-wrap"><span aria-hidden="true">⌕</span><input id="roster-search" type="search" placeholder="Find character…" aria-label="Search characters" value="'+esc(rosterSearch)+'"></div></div><div class="roster-list">'+rosterMarkup(c)+'</div><div class="roster-summary"><div><span>Total tickets</span><strong>'+fmt(totalTickets)+'</strong></div><div><span>Paid rolls</span><strong>'+fmt(totalRolls)+'</strong></div></div><div class="roster-actions">'+button('Import','import','secondary compact')+button('Export','export','secondary compact')+'</div></aside>'+
      '<div class="character-sheet">'+(c?characterMarkup(c):'<section class="panel no-character">'+empty('Create your first character','Every character starts with one ability slot. Add a profile and grant tickets or shards.',button('+ Add character','add-character','primary'))+'</section>')+'</div></div>';
  }
  function progress(value,max,label) {
    return '<div class="progress" role="progressbar" aria-label="'+esc(label)+'" aria-valuenow="'+value+'" aria-valuemax="'+max+'" aria-valuemin="0"><span style="width:'+Math.min(100,value/max*100)+'%"></span></div>';
  }
  function groupCollection(c) {
    const groups = new Map();
    c.pools.forEach(p=>{ if(!groups.has(p.name))groups.set(p.name,[]); });
    c.rewards.forEach((r,i)=>{
      if(!groups.has(r.poolName))groups.set(r.poolName,[]);
      groups.get(r.poolName).push({...r,roll:i+1});
    });
    const used=C.equippedCount(c), capacity=C.slotCapacity(c);
    const id='data-id="'+esc(c.id)+'"';
    return [...groups].map(([name,rewards])=>{
      const key=c.id+'|'+name;
      const open=foldedGroups.get(key)??true;
      return '<details class="panel reward-group" data-fold-key="'+esc(key)+'"'+(open?' open':'')+'><summary class="fold-head"><span>'+esc(name)+'</span><span class="group-count">'+fmt(rewards.length)+'</span></summary>'+
        (rewards.length?'<div class="reward-grid">'+[...rewards].reverse().map(r=>'<article class="reward-card '+rarityClass(r.rarity)+'"><div class="reward-card-top"><div class="min-0"><h3>'+esc(r.name)+'</h3><span class="entry-origin">'+esc(r.source)+'</span></div>'+rarityTag(r.rarity)+'</div>'+(r.notes?'<details class="reward-notes"><summary>Details</summary><p>'+esc(r.notes)+'</p></details>':'')+
          '<div class="reward-card-foot"><div><span class="reward-date">Roll '+r.roll+' · '+esc(date(r.at))+'</span>'+(r.equipped?'<span class="equipped-tag">Equipped</span>':'')+'</div>'+button(r.equipped?'Unequip':'Equip','toggle-equip',r.equipped?'secondary compact':'primary compact',id+' data-reward="'+esc(r.id)+'"',!r.equipped&&used>=capacity)+'</div></article>').join('')+'</div>':'<p class="group-empty">No '+esc(name.toLowerCase())+' acquired.</p>')+'</details>';
    }).join('');
  }
  function characterMarkup(c) {
    const id='data-id="'+esc(c.id)+'"';
    const capacity=C.slotCapacity(c), used=C.equippedCount(c), rolls=C.rollCount(c);
    const next=capacity*5, remaining=next-rolls;
    const equipped=c.rewards.filter(r=>r.equipped);
    const slotSteps=Array.from({length:5},(_,i)=>'<span class="'+(i<rolls%5?'filled':'')+'"></span>').join('');
    return '<section class="panel identity"><div class="profile-top"><div><h2>'+esc(c.name)+'</h2><p>Owned by '+esc(c.owner)+'</p></div><div class="inline-actions">'+button('Copy summary','copy-summary','secondary compact',id)+button('Edit profile','edit-character','secondary compact',id)+button('Delete','delete-character','danger-text compact',id)+'</div></div>'+
      '<div class="profile-body"><div class="portrait-column"><div class="profile-portrait">'+(c.portrait?'<img src="'+esc(c.portrait)+'" alt="Portrait of '+esc(c.name)+'">':'<div class="portrait-placeholder"><span>'+esc(Array.from(c.name)[0].toUpperCase())+'</span><small>No portrait</small></div>')+'</div><div class="inline-actions portrait-actions">'+button(c.portrait?'Change image':'Upload image','upload-portrait','secondary compact',id)+(c.portrait?button('Remove','remove-portrait','subtle compact',id):'')+'</div></div>'+
      '<div class="profile-info"><div class="profile-notes"><h3>Profile notes</h3>'+(c.notes?'<p>'+esc(c.notes)+'</p>':'<p class="muted">No notes yet. Edit the profile to add character information.</p>')+'</div>'+
      '<div class="identity-stats"><div><span>Collected rewards</span><strong>'+fmt(rolls)+'</strong></div><div><span>Paid rolls</span><strong>'+fmt(rolls)+'</strong></div><div><span>Equipped slots</span><strong>'+fmt(used)+' <small>/ '+fmt(capacity)+'</small></strong></div></div>'+'<div class="inline-actions">'+button('Select for wheel ↗','character-to-wheel','primary',id)+button('Edit personal reward lists ↗','character-to-library','secondary',id)+'</div></div></div></section>'+
      '<section class="panel personal-lists"><div class="panel-head"><div><h2>Personal wheel lists</h2><p>Potential rewards for this character only.</p></div>'+button('Manage lists','character-to-library','secondary compact',id)+'</div><div class="personal-list-grid">'+c.pools.map(p=>'<div><span>'+esc(p.name)+'</span><strong>'+fmt(p.entries.length)+' <small>entries</small></strong></div>').join('')+(c.pools.length?'':'<p class="muted small">No reward lists yet.</p>')+'</div></section>'+
      '<div class="resource-grid"><section class="panel resource-card"><div class="panel-head"><h2>Ticket shards</h2>'+button('Adjust goal','threshold','subtle compact',id)+'</div><div class="resource-value"><strong>'+fmt(c.shards)+'</strong><span>/ '+fmt(c.threshold)+'</span></div>'+progress(c.shards,c.threshold,'Ticket shard progress')+'<p class="help">'+fmt(c.threshold-c.shards)+' more '+(c.threshold-c.shards===1?'shard':'shards')+' until the next ticket.</p><div class="counter-actions">'+button('−1','change-shards','secondary',id+' data-delta="-1"',c.shards===0)+button('+1','change-shards','primary',id+' data-delta="1"')+button('Custom','custom-shards','secondary',id)+'</div></section>'+
      '<section class="panel resource-card"><div class="panel-head"><h2>Tickets</h2><span class="muted small">1 ticket = 1 spin</span></div><div class="resource-value"><strong>'+fmt(c.tickets)+'</strong><span>available</span></div><p class="help">Shards automatically convert into tickets at the selected goal.</p><div class="counter-actions">'+button('−1','change-tickets','secondary',id+' data-delta="-1"',c.tickets===0)+button('+1','change-tickets','primary',id+' data-delta="1"')+button('Custom','custom-tickets','secondary',id)+'</div></section>'+
      '<section class="panel resource-card slot-resource"><div class="panel-head"><h2>Ability slots</h2><span class="muted small">'+fmt(rolls)+' rolls</span></div><div class="resource-value"><strong class="capacity">'+fmt(used)+' / '+fmt(capacity)+'</strong><span>equipped</span></div><div class="slot-steps" role="progressbar" aria-label="Next ability slot" aria-valuemin="0" aria-valuemax="5" aria-valuenow="'+rolls%5+'">'+slotSteps+'</div><p class="help">'+fmt(rolls%5)+' / 5 toward next slot · unlock at '+fmt(next)+' total rolls.</p><div class="slot-next">'+fmt(remaining)+' more '+(remaining===1?'roll':'rolls')+' for slot '+fmt(capacity+1)+'</div></section></div>'+
      '<section class="panel progression"><div class="panel-head"><div><h2>Active loadout</h2><p>Each paid roll remains in the collection; slots only limit equipped rewards.</p></div><span class="pill">'+fmt(capacity-used)+' free</span></div><div class="equipped-list">'+equipped.map(r=>'<div class="equipped-row '+rarityClass(r.rarity)+'"><span class="slot-indicator">✓</span><div class="min-0"><strong>'+esc(r.name)+'</strong><span>'+esc(r.source)+'</span></div>'+rarityTag(r.rarity)+button('Unequip','toggle-equip','secondary compact',id+' data-reward="'+esc(r.id)+'"')+'</div>').join('')+(capacity>used?'<div class="empty-slot"><span aria-hidden="true">+</span>'+fmt(capacity-used)+' free '+(capacity-used===1?'slot':'slots')+'</div>':'')+'</div></section>'+
      '<div class="collection-heading"><h2>Reward collection</h2><span class="muted">'+fmt(rolls)+' collected</span></div><div class="collection-groups">'+groupCollection(c)+(!c.pools.length&&!rolls?'<section class="panel">'+empty('The collection is empty','Create a reward list and spend a ticket to acquire rewards.')+'</section>':'')+'</div>';
  }
  function render() {
    resizeObserver?.disconnect();resizeObserver=null;
    document.querySelectorAll('[data-route]').forEach(a=>{const active=a.dataset.route===activeRoute;a.classList.toggle('active',active);if(active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});
    document.querySelector('#breadcrumb').textContent=routes[activeRoute];
    document.title=routes[activeRoute]+' — Redline';
    if(activeRoute==='library')renderLibrary();
    else if(activeRoute==='characters')renderCharacters();
    else renderWheel();
    storageStatus();syncControls();
  }
  function editPool(characterId,id='') {
    requireEdit();
    const c=C.getCharacter(state,characterId), pool=id?C.getPool(state,characterId,id):null;
    modal(pool?'Rename list':'Create reward list','<p class="dialog-copy">Character: <strong>'+esc(c.name)+'</strong></p>'+field('List name','name',pool?.name??'',{max:80,placeholder:'e.g. Magic abilities'}),pool?'Save changes':'Create list',f=>{
      if(pool)pool.name=C.clean(f.get('name'),'List name',80);
      else C.addPool(state,characterId,f.get('name'));
      commit(pool?'List renamed.':'Reward list created.');
    });
  }
  function editEntry(characterId,poolId,entryId='') {
    requireEdit();
    const c=C.getCharacter(state,characterId), pool=C.getPool(state,characterId,poolId);
    const entry=pool.entries.find(e=>e.id===entryId);
    modal(entry?'Edit reward':'Add reward', '<p class="dialog-copy">Character: <strong>'+esc(c.name)+'</strong> · List: <strong>'+esc(pool.name)+'</strong></p>'+field('Reward name','name',entry?.name??'',{placeholder:'e.g. Lightning Magic'})+field('Origin / source','source',entry?.source??'',{max:160,placeholder:'e.g. Tempest lineage'})+'<label class="field"><span>Rarity</span><select name="rarity">'+rarityOptions(entry?.rarity??'Unrated')+'</select></label><label class="field"><span>Notes (optional)</span><textarea name="notes" maxlength="1000" rows="4" placeholder="Description, effects or reference…">'+esc(entry?.notes??'')+'</textarea></label>',entry?'Save changes':'Add reward',f=>{
      C.upsertEntry(state,characterId,poolId,{name:f.get('name'),source:f.get('source'),notes:f.get('notes'),rarity:f.get('rarity')??'Unrated'},entryId);
      commit(entry?'Reward updated.':'Reward added to '+pool.name+'.');
    });
  }
  function bulkEntries(characterId,poolId) {
    requireEdit();
    const c=C.getCharacter(state,characterId),pool=C.getPool(state,characterId,poolId);
    modal('Bulk add rewards','<p class="dialog-copy">Add one reward per line to '+esc(c.name)+'’s <strong>'+esc(pool.name)+'</strong>. Use Reward | Origin | Rarity | Notes. Rarity and notes are optional; the older Reward | Origin | Notes format also works.</p><label class="field"><span>Rewards</span><textarea name="entries" rows="8" required placeholder="Lightning Magic | Tempest lineage | Rare&#10;Steady | Discipline | Common | Resists distraction"></textarea></label>','Add rewards',f=>{
      const lines=String(f.get('entries')??'').split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
      if(!lines.length)throw new Error('Enter at least one reward.');
      const parsed=lines.map((line,i)=>{
        const parts=line.split('|');
        if(parts.length<2)throw new Error('Line '+(i+1)+': use Reward | Origin | Optional notes.');
        const tier=C.RARITIES.find(r=>r.toLowerCase()===String(parts[2]??'').trim().toLowerCase());
        return {name:C.clean(parts[0],'Line '+(i+1)+' reward'),source:C.clean(parts[1],'Line '+(i+1)+' origin',160),
          rarity:tier??'Unrated',notes:C.clean(parts.slice(tier?3:2).join('|'),'Line '+(i+1)+' notes',1000,true)};
      });
      // Validate every line before adding any of them.
      parsed.forEach(entry=>C.upsertEntry(state,characterId,poolId,entry));
      commit(parsed.length+' rewards added to '+pool.name+'.');
    });
  }
  function editCharacter(id='') {
    requireEdit();
    const c=id?C.getCharacter(state,id):null;
    modal(c?'Edit character':'Create character',field('Character name','name',c?.name??'',{placeholder:'Name'})+field('Owner / player','owner',c?.owner??'',{placeholder:'Player name'})+'<label class="field"><span>Profile notes (optional)</span><textarea name="notes" maxlength="4000" rows="5" placeholder="Biography, campaign details, personality…">'+esc(c?.notes??'')+'</textarea></label>'+(c?'':field('Shards required per ticket','threshold',state.defaultThreshold,{type:'number',min:1})+field('Starting tickets','tickets',0,{type:'number',min:0})),c?'Save changes':'Create character',f=>{
      if(c) {
        C.updateCharacter(c,{name:f.get('name'),owner:f.get('owner'),notes:f.get('notes')??''});
      } else {
        const newChar=C.addCharacter(state,{name:f.get('name'),owner:f.get('owner'),notes:f.get('notes')??'',threshold:n(f,'threshold'),tickets:n(f,'tickets')});
        detailId=newChar.id;C.selectCharacter(state,newChar.id);search='';libraryRarity=C.ALL;
      }
      commit(c?'Character updated.':'Character created with their own Abilities, Traits and Items lists.');
    });
  }
  function setGoal(c) {
    modal('Shard threshold', '<p class="dialog-copy">Change how many shards '+esc(c.name)+' needs to earn one ticket. Lowering the goal may immediately convert existing shards; tickets already earned are kept.</p>'+field('Shards per ticket','threshold',c.threshold,{type:'number',min:1}),'Save goal',f=>{
      const earned=C.setThreshold(c,n(f,'threshold'));commit('Goal updated.'+(earned?' '+earned+' new ticket(s) earned.':''));
    });
  }
  function changeResource(c,type,delta) {
    if(type==='shards') {
      const earned=C.adjustShards(c,delta);
      commit(earned?fmt(earned)+' ticket'+(earned===1?'':'s')+' earned!':'Shards updated.');
    } else { C.adjustTickets(c,delta);commit('Tickets updated.'); }
  }
  function customResource(c,type) {
    modal('Adjust '+type,'<p class="dialog-copy">Enter a positive number to add '+type+' or a negative number to subtract them. Balances cannot go below zero.</p>'+field('Adjustment','delta',0,{type:'number',min:-C.MAX}),'Apply',f=>changeResource(c,type,n(f,'delta')));
  }
  function dataDialog() {
    modal('Data & settings','<div class="settings-section"><h3>Default ticket threshold</h3><p class="help">Applied to new characters. Existing characters keep their own thresholds.</p>'+field('Shards per ticket','defaultThreshold',state.defaultThreshold,{type:'number',min:1})+'</div><div class="settings-section"><h3>Backups</h3><p class="help">Export a JSON backup before changing campaigns or resolving a cloud conflict.</p><div class="inline-actions">'+button('Export backup','export','secondary compact')+button('Import backup','import','secondary compact')+'</div></div><div class="settings-section"><h3>Campaign data</h3><p class="help">Load sample entries only into an empty campaign, or reset all campaign data.</p><div class="inline-actions">'+button('Load demo','demo','secondary compact','',state.characters.length>0||pendingRewards()>0)+button('Reset all data','reset','danger-text compact')+'</div></div>','Save settings',f=>{
      state.defaultThreshold=C.number(n(f,'defaultThreshold'),'Default threshold',1);commit('Settings saved.');
    });
  }
  function exportBackup() {
    const blob=new Blob([JSON.stringify(state,null,2)],{type:'application/json'});
    const url=URL.createObjectURL(blob), a=document.createElement('a');
    a.href=url;a.download='redline-v3-backup-'+new Date().toISOString().slice(0,10)+'.json';
    document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);
    toast('Backup exported.');
  }
  function summaryText(c) {
    const lines=[c.name,'Owner: '+c.owner,'','Tickets: '+c.tickets,'Ticket shards: '+c.shards+' / '+c.threshold,
      'Equipped slots: '+C.equippedCount(c)+' / '+C.slotCapacity(c),'Paid rolls: '+C.rollCount(c),
      'Next slot: '+(C.slotCapacity(c)*5)+' rolls','',c.notes?'Profile notes: '+c.notes:'','Rewards:'];
    c.rewards.forEach(r=>lines.push('• '+r.name+' — '+r.source+' ['+r.poolName+', '+r.rarity+']'+(r.equipped?' (equipped)':'')));
    return lines.join('\n');
  }
  async function copySummary(c) {
    const text=summaryText(c);
    try {
      if(!navigator.clipboard?.writeText)throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      toast('Character summary copied.');
    }catch{
      modal('Character summary','<p class="dialog-copy">Select and copy the summary below.</p><label class="field"><span>Summary</span><textarea rows="12" readonly>'+esc(text)+'</textarea></label>','',null);
    }
  }
  function compressedPortrait(file) {
    return new Promise((resolve,reject)=>{
      if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>15000000){
        reject(new Error('Choose a JPG, PNG or WebP under 15 MB.'));return;
      }
      const url=URL.createObjectURL(file), image=new Image();
      image.onload=()=>{
        try {
          const side=Math.min(image.naturalWidth,image.naturalHeight);
          if(!side)throw new Error('Invalid image.');
          const canvas=document.createElement('canvas');canvas.width=canvas.height=Math.min(400,side);
          const ctx=canvas.getContext('2d');ctx.fillStyle='#222329';ctx.fillRect(0,0,canvas.width,canvas.height);
          ctx.drawImage(image,(image.naturalWidth-side)/2,(image.naturalHeight-side)/2,side,side,0,0,canvas.width,canvas.height);
          let data=canvas.toDataURL('image/jpeg',.78);
          if(data.length>350000)data=canvas.toDataURL('image/jpeg',.55);
          resolve(data);
        }catch(error){reject(error);}
        finally{URL.revokeObjectURL(url);}
      };
      image.onerror=()=>{URL.revokeObjectURL(url);reject(new Error('Unable to decode this image.'));};
      image.src=url;
    });
  }
  portraitFile.addEventListener('change',async()=>{
    const file=portraitFile.files[0], id=portraitFile.dataset.character;
    portraitFile.value='';if(!file)return;
    try {
      const data=await compressedPortrait(file);requireEdit();
      C.setPortrait(C.getCharacter(state,id),data);
      commit('Portrait updated.');
    }catch(error){toast(error.message,true);}
  });
  document.addEventListener('toggle', e=>{
    if(e.target.matches?.('details[data-fold-key]')&&e.target.isConnected)foldedGroups.set(e.target.dataset.foldKey,e.target.open);
  },true);
  function loadDemo() {
    if(state.characters.length||pendingRewards())throw new Error('Demo data can only be loaded into an empty campaign.');
    const c=C.addCharacter(state,{name:'Demo Character',owner:'Demo Player',tickets:10});detailId=c.id;
    const a=c.pools.find(p=>p.name.toLowerCase()==='abilities')??C.addPool(state,c.id,'Abilities');
    const b=c.pools.find(p=>p.name.toLowerCase()==='traits')??C.addPool(state,c.id,'Traits');
    const items=c.pools.find(p=>p.name.toLowerCase()==='items')??C.addPool(state,c.id,'Items');
    [['Storm Bolt','Tempest magic','Rare'],['Aegis','Guardian arts','Uncommon'],['Blink','Spatial magic','Epic'],['Soul Sight','Mystic eyes','Legendary'],['Flame Veil','Pyromancy','Common'],['Iron Pulse','Arcane forge','Rare']].forEach(([name,source,rarity])=>C.upsertEntry(state,c.id,a.id,{name,source,rarity,notes:''}));
    [['Steady','Discipline','Rare'],['Quick Study','Natural talent','Common'],['Iron Resolve','Trial of endurance','Epic'],['Restful','Recovery','Uncommon']].forEach(([name,source,rarity])=>C.upsertEntry(state,c.id,b.id,{name,source,rarity,notes:''}));
    [['Wardstone','Ancient ruin','Uncommon'],['Silver Key','Wandering merchant','Common'],['Phoenix Feather','Mythical creature','Legendary']].forEach(([name,source,rarity])=>C.upsertEntry(state,c.id,items.id,{name,source,rarity,notes:''}));
    const other=C.addCharacter(state,{name:'Second Character',owner:'Demo Player',tickets:5});
    C.upsertEntry(state,other.id,other.pools[0].id,{name:'Moon Shield',source:'Lunar rite',rarity:'Rare'});
    C.upsertEntry(state,other.id,other.pools[1].id,{name:'Alert',source:'Training',rarity:'Common'});
    C.upsertEntry(state,other.id,other.pools[2].id,{name:'Cinder Amulet',source:'Smithy',rarity:'Uncommon'});
    C.adjustShards(c,Math.min(2,c.threshold-1));C.selectCharacter(state,c.id);commit('Demo characters loaded with separate reward lists.');
  }
  document.addEventListener('click', e=>{
    const target=e.target.closest('[data-action]');
    if(!target||target.disabled)return;
    const {action,id,pool,delta,reward}=target.dataset;
    const characterId=target.dataset.character??state.wheel.character;
    if(target.tagName==='A')e.preventDefault();
    safe(()=>{
      if(spinning && !['view-character','export','data','cloud','close-dialog'].includes(action))return;
      if(!campaignEditable()&&!allowedReadActions.has(action))throw Error('You have read-only access or synchronization is paused.');
      switch(action) {
        case 'close-dialog':closeDialog();break;
        case 'data':dataDialog();break;
        case 'cloud':cloudUI?.open();break;
        case 'export':exportBackup();break;
        case 'import':closeDialog();importFile.click();break;
        case 'demo':closeDialog();loadDemo();break;
        case 'reset':confirmAction('Reset campaign?','This permanently clears all characters, rewards, tickets, and roll history in the current campaign. In cloud mode, this affects every collaborator. Export a backup first.','Reset everything',()=>{stopAnimation();state=C.newState();detailId='';search='';rosterSearch='';libraryRarity=C.ALL;foldedGroups.clear();commit('Campaign reset.');});break;
        case 'spin':runSpin(false);break;
        case 'preview':runSpin(true);break;
        case 'shuffle':C.shuffleWheel(state);rotation=0;commit('Wheel order shuffled.');break;
        case 'reset-position':rotation=0;render();break;
        case 'add-pool':editPool(characterId);break;
        case 'rename-pool':editPool(characterId,pool);break;
        case 'delete-pool':confirmAction('Delete list?', 'Delete '+C.getPool(state,characterId,pool).name+' and its rewards from the wheel? Previously acquired rewards are kept.', 'Delete list',()=>{C.deletePool(state,characterId,pool);commit('List deleted.');});break;
        case 'add-entry':editEntry(characterId,pool);break;
        case 'bulk-entry':bulkEntries(characterId,pool);break;
        case 'edit-entry':editEntry(characterId,pool,id);break;
        case 'delete-entry':confirmAction('Delete reward?','Remove this reward from the list? Previously awarded copies will remain on character sheets.','Delete reward',()=>{C.deleteEntry(state,characterId,pool,id);commit('Reward deleted.');});break;
        case 'send-pool':case 'shuffle-pool':case 'send-all':
          C.selectCharacter(state,characterId);if(campaignEditable())C.selectRarity(state,C.ALL,characterId);if(action==='shuffle-pool')C.shuffleWheel(state);rotation=0;save();routeTo('wheel');toast(action==='shuffle-pool'?'Personal wheel shuffled.':'Personal reward lists loaded.');break;
        case 'select-character':detailId=id;C.selectCharacter(state,id);rotation=0;search='';libraryRarity=C.ALL;save();render();break;
        case 'view-character':detailId=id;routeTo('characters');break;
        case 'add-character':editCharacter();break;
        case 'edit-character':editCharacter(id);break;
        case 'upload-portrait':portraitFile.dataset.character=id;portraitFile.click();break;
        case 'remove-portrait':C.setPortrait(C.getCharacter(state,id),'');commit('Portrait removed.');break;
        case 'copy-summary':copySummary(C.getCharacter(state,id));break;
        case 'delete-character':confirmAction('Delete character?', 'Delete '+C.getCharacter(state,id).name+', including all personal reward lists, tickets, rewards and roll history?','Delete character',()=>{C.deleteCharacter(state,id);commit('Character deleted.');});break;
        case 'character-to-wheel':detailId=id;C.selectCharacter(state,id);rotation=0;save();routeTo('wheel');break;
        case 'character-to-library':detailId=id;C.selectCharacter(state,id);search='';libraryRarity=C.ALL;save();routeTo('library');break;
        case 'threshold':setGoal(C.getCharacter(state,id));break;
        case 'change-shards':changeResource(C.getCharacter(state,id),'shards',Number(delta));break;
        case 'change-tickets':changeResource(C.getCharacter(state,id),'tickets',Number(delta));break;
        case 'custom-shards':customResource(C.getCharacter(state,id),'shards');break;
        case 'custom-tickets':customResource(C.getCharacter(state,id),'tickets');break;
        case 'toggle-equip':{const equipped=C.toggleEquip(C.getCharacter(state,id),reward);commit(equipped?'Reward equipped.':'Reward unequipped.');break;}
      }
    });
  });
  document.addEventListener('change',e=>safe(()=>{
    if(spinning)return;
    if(e.target.id==='rarity-select'){requireEdit();C.selectRarity(state,e.target.value);rotation=0;commit();}
    if(e.target.id==='library-rarity'){libraryRarity=e.target.value;render();}
    if(e.target.id==='character-select'||e.target.id==='library-character-select'){C.selectCharacter(state,e.target.value);detailId=e.target.value;rotation=0;search='';libraryRarity=C.ALL;commit();}
    if(e.target.id==='duration-select'){state.wheel.duration=Number(e.target.value);save();}
  }));
  document.addEventListener('input',e=>{
    if(e.target.id==='roster-search'){
      rosterSearch=e.target.value;
      const roster=document.querySelector('.roster-list');
      if(roster)roster.innerHTML=rosterMarkup(detailCharacter());
    }
    if(e.target.id==='reward-search'){
      search=e.target.value;
      const grid=document.querySelector('.pool-grid');
      const c=currentCharacter();if(grid&&c){grid.innerHTML=c.pools.map(p=>poolMarkup(p,c.id)).join('');syncControls();}
    }
  });
  importFile.addEventListener('change',async()=>{
    const file=importFile.files[0];importFile.value='';
    if(!file)return;
    try {
      const imported=C.validateState(JSON.parse(await file.text()));
      confirmAction('Replace campaign data?', 'Import this backup? It will replace all current lists, characters, and progression in the current campaign. In cloud mode, everyone receives the replacement.','Import backup',()=>{
        stopAnimation();state=imported;detailId='';search='';rosterSearch='';libraryRarity=C.ALL;foldedGroups.clear();commit('Backup imported.');
      });
    } catch(error){toast('Import failed: '+error.message,true);}
  });
  window.addEventListener('hashchange',()=>{
    const next=location.hash.slice(1);
    if(!Object.hasOwn(routes,next)){history.replaceState(null,'','#wheel');activeRoute='wheel';}
    else { if(next!==activeRoute)stopAnimation();activeRoute=next; }
    render();window.scrollTo(0,0);
  });
  window.addEventListener('storage',e=>{
    if(e.key!==KEY||cloudUI?.isConnected())return;
    try{
      stopAnimation();closeDialog();state=e.newValue?C.validateState(JSON.parse(e.newValue)):C.newState();
      saved=!!e.newValue;render();toast('Campaign synchronized from another tab.');
    }catch{toast('Could not synchronize campaign data.',true);}
  });
  document.querySelector('.skip').addEventListener('click',e=>{e.preventDefault();document.querySelector('#workspace').focus();});
  const initial=location.hash.slice(1);
  if(Object.hasOwn(routes,initial))activeRoute=initial;
  else history.replaceState(null,'','#wheel');
  render();
  if(window.RedlineCloudUI){
    cloudUI=window.RedlineCloudUI.mount({
      getState:()=>state,
      applyState:next=>{stopAnimation();closeDialog();state=next;detailId=state.wheel.character;search='';rosterSearch='';libraryRarity=C.ALL;foldedGroups.clear();render();},
      status:()=>{storageStatus();syncControls();},
      toast,exportBackup
    });
    syncControls();
  }
})();
;
