import { BACKEND_URL } from './config.js';
const status=document.querySelector('#status'), position=document.querySelector('#position');
const token=new URLSearchParams(location.search).get('token');
let coord='';
async function refresh(){
  if(!token){status.textContent='Invalid share link.';return;}
  try{const r=await fetch(BACKEND_URL,{method:'POST',headers:{'Content-Type':'text/plain'},body:JSON.stringify({action:'shareLocation',shareToken:token})});const d=await r.json();if(!d.ok)throw new Error(d.error||'Share unavailable');
    coord=`${Number(d.lat).toFixed(6)}, ${Number(d.lng).toFixed(6)}`;document.querySelector('#coords').textContent=coord;document.querySelector('#details').textContent=`Last position update: ${new Date(Number(d.timestamp)).toLocaleString()} · Link expires: ${new Date(Number(d.expiresAt)).toLocaleString()}`;position.hidden=false;status.textContent='Location updated '+new Date().toLocaleTimeString();
  }catch(e){position.hidden=true;status.textContent=e.message;}}
document.querySelector('#copy').addEventListener('click',async()=>{try{await navigator.clipboard.writeText(coord);status.textContent='Coordinates copied.';}catch(e){status.textContent='Clipboard access unavailable.';}});
refresh();setInterval(refresh,30000);
