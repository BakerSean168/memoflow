import {createServer} from 'node:http';
import {createGrants} from '../web/local-fixture.ts';
import {failure} from '../web/src/local/protocol.ts';
import {endpoint, profiles, projects, request, type Capture, type Result} from './protocol.ts';

// The fixture simulates one active Profile. Switching invalidates every previous grant.
export function createAdapter() {
  const grants = createGrants();
  const records = new Map<string, Map<string, Capture>>();
  let current: string = profiles[0];
  let lockedUntil = 0;
  return (input: unknown): Result => {
    const parsed = request.safeParse(input);
    if (!parsed.success) return failure(crypto.randomUUID(),'invalid');
    const req = parsed.data;
    const {requestId, profile} = req;
    if(req.version !== 1) return failure(requestId,'incompatible');
    const now = Date.now();
    if(now < lockedUntil) return failure(requestId,'locked');
    if(profile !== current) {
      if(req.method !== 'confirm') return failure(requestId,'denied');
      grants.revoke();
      current = profile;
    }
    const grant = grants.authorize(req,now);
    if (grant) return grant;
    if (!('session' in req)) return failure(requestId,'denied');
    const items = records.get(current) ?? new Map<string, Capture>();
    records.set(current, items);
    const knowledge = profile === profiles[0] ? [projects[0]] : [];
    switch(req.method) {
      case 'disconnect':
        grants.disconnect(req.session);
        return {kind:'disconnected',requestId};
      case 'fixture.fail':
        grants.revoke();
        if(req.fault === 'locked') lockedUntil = now + 10000;
        return failure(requestId,req.fault);
      case 'captures.list':
        return {kind:'index',requestId,knowledge,items:Array.from(items,([key,data])=>({
          key,type:data.type,project:data.project,name:data.name,
          ...(data.type === 'group' ? {} : {source:data.source}),
        }))};
      case 'captures.get':
        return {kind:'receipt',requestId,key:req.key,data:items.get(req.key) ?? null};
      case 'captures.create': {
        const {key,data} = req;
        if(data.type === 'knowledge' && !knowledge.some(p=>p===data.project)) return failure(requestId,'denied');
        const prior = items.get(key);
        if(prior && JSON.stringify(prior)!==JSON.stringify(data)) return failure(requestId,'conflict');
        items.set(key,data);
        return {kind:'receipt',requestId,key,data};
      }
    }
  };
}

export function listener(extensionId:string) {
  if(!/^[a-p]{32}$/.test(extensionId)) throw new Error('请提供 chrome://extensions 显示的扩展 ID');
  const dispatch = createAdapter();
  return createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','application/json');
    if(req.socket.localAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:'+req.socket.localPort ||
      req.headers.origin !== 'chrome-extension://'+extensionId || req.method !== 'POST' ||
      req.url !== new URL(endpoint).pathname || req.headers['content-type'] !== 'application/json'){
      res.statusCode=403;
      res.end(JSON.stringify(failure(crypto.randomUUID(),'denied')));
      return;
    }
    try {
      let body='';
      req.setEncoding('utf8');
      for await(const chunk of req){
        body+=chunk;
        if(body.length>150000) throw new Error();
      }
      res.end(JSON.stringify(dispatch(JSON.parse(body))));
    } catch {
      res.statusCode=400;
      res.end(JSON.stringify(failure(crypto.randomUUID(),'invalid')));
    }
  });
}

if(import.meta.main) listener(process.argv[2] ?? '').listen(Number(new URL(endpoint).port),'127.0.0.1',()=>{
  console.log('MemoFlow 扩展内存演示已启动，Ctrl+C 停止并清空');
});
