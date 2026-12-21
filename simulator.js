// Usage: BASE_URL=http://localhost:3000 node simulator.js
const BASE=process.env.BASE_URL||'http://localhost:3000';
async function post(p,body,token,headers={}){ const r=await fetch(BASE+p,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{}),...headers},body:JSON.stringify(body)}); return r.json(); }
(async()=>{
  const a=await post('/api/eval/actors',{riders:100,restaurants:10,customers:100,near:{lat:12.97,lng:77.59},rider_capacity:2});
  for(const r of a.riders) await post(`/api/riders/${r.id}/location`,{lat:12.97+Math.random()*0.05,lng:77.59+Math.random()*0.05},r.token);
  const t0=Date.now(); let delivered=0;
  for(let i=0;i<300;i++){
    const c=a.customers[i%100];
    const o=await post('/api/orders',{restaurant_id:a.restaurants[0].id,total:500,items:[{price:500,qty:1}]},c.token,{'Idempotency-Key':'sim-'+i});
    await post(`/api/orders/${o.id}/status`,{status:'ACCEPTED'},a.restaurants[0].token);
    await post(`/api/orders/${o.id}/status`,{status:'READY'},a.restaurants[0].token);
  }
  console.log('orders created in',Date.now()-t0,'ms');
})();