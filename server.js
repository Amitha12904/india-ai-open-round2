const express=require('express');
const jwt=require('jsonwebtoken');
const crypto=require('crypto');
const cors=require('cors');
const app=express();
const PORT=process.env.PORT||3000;
const JWT_SECRET=process.env.JWT_SECRET||'tomato-secret';
const WEBHOOK_SECRET=process.env.WEBHOOK_SECRET||'whsec_aiopen_r2_test';
const ENABLE_EVAL=process.env.ENABLE_EVAL==='true';

app.use('/api/payments/webhook', express.raw({type:'*/*'}));
app.use(express.json());
app.use(cors());

let seq=1;
const users=new Map(), orders=new Map(), riders=new Map(), offers=new Map();
const idem=new Map(), webhookEvents=new Set(), sseClients=new Map();
const dispatchQueue=[];

const uid=(p)=>p+'_'+(seq++)+'_'+Date.now().toString(36);
const err=(res,code,msg)=>res.status(code).json({error:{code,message:msg}});
const distKm=(a,b)=>{const R=6371,dLa=(b.lat-a.lat)*Math.PI/180,dLo=(b.lng-a.lng)*Math.PI/180;const x=Math.sin(dLa/2)**2+Math.cos(a.lat*Math.PI/180)*Math.cos(b.lat*Math.PI/180)*Math.sin(dLo/2)**2;return 2*R*Math.asin(Math.sqrt(x));};
const etaMin=(r,c)=> r? Math.max(2,Math.round(distKm(r,c)/30*60)): null;

function broadcast(orderId,payload){
  const set=sseClients.get(orderId); if(!set) return;
  for(const res of set){ try{res.write(`data: ${JSON.stringify(payload)}\n\n`);}catch(e){} }
}
function emitOrder(o){
  const rider=o.rider_id?riders.get(o.rider_id):null;
  broadcast(o.id,{order_id:o.id,status:o.status,rider_id:o.rider_id||null,rider_location:rider?.location||null,eta_minutes:rider?.location?etaMin(rider.location,o.customerLoc):null,total:o.total,updated_at:new Date().toISOString()});
}

function auth(req,res,next){
  const h=req.headers.authorization; if(!h) return err(res,401,'Missing token');
  try{ req.user=jwt.verify(h.split(' ')[1],JWT_SECRET); next(); }catch(e){ return err(res,401,'Invalid token'); }
}

// M1: Auth
app.post('/api/auth/register',(req,res)=>{
  const {email,password,role='customer',name=''}=req.body||{};
  if(!email||!password) return err(res,400,'email and password required');
  if([...users.values()].find(u=>u.email===email)) return err(res,409,'User exists');
  const id=uid('user'); const u={id,email,password,role,name,capacity:2,location:null,lastSeen:0,activeOrders:0};
  users.set(id,u); if(role==='rider') riders.set(id,u);
  const token=jwt.sign({id,role,email},JWT_SECRET,{expiresIn:'7d'});
  res.status(201).json({id,token,role,email});
});
app.post('/api/auth/login',(req,res)=>{
  const {email,password}=req.body||{}; const u=[...users.values()].find(x=>x.email===email&&x.password===password);
  if(!u) return err(res,401,'Invalid credentials');
  const token=jwt.sign({id:u.id,role:u.role,email},JWT_SECRET,{expiresIn:'7d'});
  res.json({id:u.id,token,role:u.role});
});

// Eval Hook
app.post('/api/eval/actors',(req,res)=>{
  if(!ENABLE_EVAL) return err(res,403,'Eval disabled');
  const {riders:nR=0,restaurants:nRest=0,customers:nC=0,near={lat:12.97,lng:77.59},rider_capacity=2}=req.body||{};
  const mk=(role)=>{
    const id=uid(role); const u={id,email:`${role}${id}@test.com`,password:'test',role,name:role,capacity:role==='rider'?rider_capacity:2,location:near,lastSeen:Date.now(),activeOrders:0};
    users.set(id,u); if(role==='rider') riders.set(id,u);
    const token=jwt.sign({id,role,email:u.email},JWT_SECRET);
    return {id,token,capacity:u.capacity};
  };
  res.json({riders:Array.from({length:nR},()=>mk('rider')),restaurants:Array.from({length:nRest},()=>mk('restaurant')),customers:Array.from({length:nC},()=>mk('customer'))});
});

// M2: Orders + Idempotency + State Machine
const TRANS={PLACED:['ACCEPTED','CANCELLED'],ACCEPTED:['READY','CANCELLED'],READY:['PICKED_UP','CANCELLED'],PICKED_UP:['DELIVERED'],DELIVERED:[],CANCELLED:[]};

app.post('/api/orders',auth,(req,res)=>{
  const key=req.headers['idempotency-key'];
  if(!key) return err(res,400,'Idempotency-Key header required');
  if(idem.has(key)) return res.status(200).json(idem.get(key));
  const {restaurant_id,items,total,restaurant_location,customer_location,restaurant_lat,restaurant_lng,customer_lat,customer_lng}=req.body||{};
  let calcTotal=total;
  if(!calcTotal && Array.isArray(items)) calcTotal=items.reduce((s,i)=>s+(i.price||0)*(i.qty||1),0);
  if(!calcTotal) return err(res,400,'total or items required');
  const id=uid('order');
  const o={id,customer_id:req.user.id,restaurant_id:restaurant_id||'rest_1',items:items||[],total:calcTotal,status:'PLACED',payment_status:'pending',rider_id:null,
    restaurantLoc:restaurant_location||(restaurant_lat?{lat:restaurant_lat,lng:restaurant_lng}:{lat:12.97,lng:77.59}),
    customerLoc:customer_location||(customer_lat?{lat:customer_lat,lng:customer_lng}:{lat:12.98,lng:77.60}),
    created_at:new Date().toISOString(),tried_riders:[]};
  orders.set(id,o); idem.set(key,o);
  res.status(201).json(o);
});

app.post('/api/orders/:id/status',auth,(req,res)=>{
  const o=orders.get(req.params.id); if(!o) return err(res,404,'Order not found');
  const {status}=req.body||{};
  if(!TRANS[o.status]?.includes(status)) return err(res,400,`Illegal transition ${o.status} -> ${status}`);
  o.status=status;
  if(status==='READY' && !dispatchQueue.includes(o.id)) dispatchQueue.push(o.id);
  if(status==='DELIVERED' && o.rider_id){ const r=riders.get(o.rider_id); if(r) r.activeOrders=Math.max(0,r.activeOrders-1); }
  emitOrder(o); res.json(o);
});

app.get('/api/orders/:id',auth,(req,res)=>{
  const o=orders.get(req.params.id); if(!o) return err(res,404,'Order not found'); res.json(o);
});

// M3: Rider Location
app.post('/api/riders/:id/location',auth,(req,res)=>{
  const r=riders.get(req.params.id)||users.get(req.params.id);
  if(!r) return err(res,404,'Rider not found');
  const {lat,lng}=req.body||{}; if(lat==null||lng==null) return err(res,400,'lat,lng required');
  r.location={lat,lng}; r.lastSeen=Date.now();
  for(const o of orders.values()) if(o.rider_id===r.id) emitOrder(o);
  res.json({id:r.id,location:r.location,online:true});
});

// M3: Offers
app.get('/api/riders/:id/offers',auth,(req,res)=>{
  const list=[...offers.values()].filter(o=>o.rider_id===req.params.id && o.status==='PENDING' && o.expires_at>Date.now());
  res.json({offers:list.map(o=>({offer_id:o.id,order_id:o.order_id}))});
});

app.post('/api/riders/:id/offers/:offerId/accept',auth,(req,res)=>{
  const off=offers.get(req.params.offerId);
  if(!off||off.rider_id!==req.params.id) return err(res,404,'Offer not found');
  if(off.status!=='PENDING') return err(res,409,'Offer already handled');
  if(off.expires_at<Date.now()){ off.status='EXPIRED'; return err(res,410,'Offer expired'); }
  const o=orders.get(off.order_id); if(!o||o.status!=='READY') return err(res,409,'Order no longer READY');
  const rider=riders.get(req.params.id); if(!rider) return err(res,404,'Rider not found');
  if(rider.activeOrders>=rider.capacity) return err(res,409,'Rider at capacity');
  if(o.rider_id) return err(res,409,'Order already assigned');
  for(const other of offers.values()) if(other.order_id===o.id && other.id!==off.id && other.status==='PENDING') other.status='EXPIRED';
  off.status='ACCEPTED'; o.rider_id=rider.id; o.status='PICKED_UP'; rider.activeOrders++;
  emitOrder(o); res.json({offer:off,order:o});
});

// M3: Dispatch Worker
setInterval(()=>{
  const now=Date.now();
  for(const off of offers.values()) if(off.status==='PENDING' && off.expires_at<now){ off.status='EXPIRED'; const o=orders.get(off.order_id); if(o && o.status==='READY' && !dispatchQueue.includes(o.id)) dispatchQueue.push(o.id); }
  if(!dispatchQueue.length) return;
  const orderId=dispatchQueue.shift(); const o=orders.get(orderId); if(!o||o.status!=='READY'||o.rider_id) return;
  if([...offers.values()].some(x=>x.order_id===o.id && x.status==='PENDING')) return;
  const cands=[...riders.values()].filter(r=>r.location && now-r.lastSeen<60000 && r.activeOrders<r.capacity && !o.tried_riders.includes(r.id))
    .sort((a,b)=>distKm(a.location,o.restaurantLoc)-distKm(b.location,o.restaurantLoc));
  if(!cands.length){ dispatchQueue.push(orderId); return; }
  const rider=cands[0];
  if(distKm(rider.location,o.restaurantLoc)>15){ dispatchQueue.push(orderId); return; }
  o.tried_riders.push(rider.id);
  const off={id:uid('offer'),order_id:o.id,rider_id:rider.id,status:'PENDING',expires_at:now+30000,created_at:new Date().toISOString()};
  offers.set(off.id,off);
},1000);

// M4: SSE Tracking
app.get('/api/orders/:id/track',(req,res)=>{
  const o=orders.get(req.params.id); if(!o) return err(res,404,'Order not found');
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive','Access-Control-Allow-Origin':'*'});
  if(!sseClients.has(o.id)) sseClients.set(o.id,new Set()); sseClients.get(o.id).add(res);
  const rider=o.rider_id?riders.get(o.rider_id):null;
  res.write(`data: ${JSON.stringify({order_id:o.id,status:o.status,rider_location:rider?.location||null,eta_minutes:rider?.location?etaMin(rider.location,o.customerLoc):null})}\n\n`);
  req.on('close',()=>sseClients.get(o.id)?.delete(res));
});

// M6: Payments Webhook
app.post('/api/payments/webhook',(req,res)=>{
  const raw=req.body; const sig=req.headers['x-signature']||'';
  const m=sig.match(/t=(\d+),v1=([a-f0-9]+)/); if(!m) return err(res,401,'Bad signature');
  const [_,t,v1]=m; if(Math.abs(Date.now()/1000-Number(t))>300) return err(res,401,'Stale webhook');
  const expected=crypto.createHmac('sha256',WEBHOOK_SECRET).update(`${t}.${raw.toString()}`).digest('hex');
  if(!crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(v1))) return err(res,401,'Forged signature');
  let body; try{body=JSON.parse(raw.toString());}catch(e){return err(res,400,'Bad JSON');}
  if(webhookEvents.has(body.id)) return res.json({ok:true,duplicate:true});
  webhookEvents.add(body.id);
  if(body.type==='payment.succeeded'){
    const o=orders.get(body.data?.order_id); if(o){ o.payment_status='succeeded'; emitOrder(o); }
  }
  res.json({ok:true});
});

// M7: AI Support
app.post('/api/support/ask',auth,(req,res)=>{
  const {order_id,question=''} = req.body||{};
  const o=orders.get(order_id); if(!o) return res.json({answer:`I could not find order ${order_id}. Please check the order id.`,order_id,grounded:false});
  const rider=o.rider_id?riders.get(o.rider_id):null;
  const q=question.toLowerCase();
  let answer, delay_reason='none';
  if(q.includes('where')) answer=`Your order ${o.id} is ${o.status}. ${rider?`Rider is at ${rider.location?.lat},${rider.location?.lng}. ETA ${etaMin(rider.location,o.customerLoc)} minutes.`:'No rider assigned yet.'}`;
  else if(q.includes('late')){ delay_reason = !rider?'no_rider_assigned': o.status==='READY'?'waiting_for_rider':'rider_en_route'; answer=`Your order ${o.id} is ${o.status}. Delay reason: ${delay_reason}.`; }
  else answer=`Your order ${o.id} is ${o.status}, total ${o.total}, payment ${o.payment_status}.`;
  res.json({answer,order_id,status:o.status,delay_reason,grounded:true,source:'order_db'});
});

app.get('/docs',(req,res)=>res.json({openapi:'3.0.0',info:{title:'Tomato Live',version:'1.0'},paths:{'/api/orders':{post:{}},'/api/orders/{id}/track':{get:{}}}}));
app.get('/health',(req,res)=>res.json({ok:true}));
app.use((req,res)=>err(res,404,'Not found'));
app.listen(PORT,()=>console.log(`Tomato Live on ${PORT}`));
module.exports = app;