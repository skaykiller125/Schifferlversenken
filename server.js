
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static("public"));
app.get("/health", (_, res) => res.send("ok"));

const rooms = new Map();
const makeCode = () => crypto.randomBytes(3).toString("hex").toUpperCase();
const dirs = {
  H:[0,1], V:[1,0], DR:[1,1], UR:[-1,1]
};
const cellsFor = (r,c,len,dir,n) => {
  const [dr,dc] = dirs[dir];
  const cells=[];
  for(let i=0;i<len;i++){
    const rr=r+dr*i, cc=c+dc*i;
    if(rr<0||cc<0||rr>=n||cc>=n) return null;
    cells.push(`${rr},${cc}`);
  }
  return cells;
};
function publicState(room, player) {
  const me=room.players[player], opp=room.players[1-player];
  const hideShips = p => p.ships.map(s=>({length:s.length,cells:s.cells}));
  return {
    code:room.code, settings:room.settings, phase:room.phase, turn:room.turn,
    player, players:room.players.map(p=>({name:p.name,ready:p.ready})),
    ownShips:hideShips(me), ownHits:me.hits, ownMisses:me.misses,
    enemyHits:opp.hits, enemyMisses:opp.misses,
    specials:me.specials, winner:room.winner,
    placementQueue:me.queue, currentShip:me.queue[0] || null,
    message:room.message
  };
}
function emitRoom(room) {
  room.players.forEach((p,i)=>{ if(p.socket) p.socket.emit("state",publicState(room,i)); });
}
function fail(socket,msg){ socket.emit("errorMsg",msg); }

io.on("connection", socket => {
  socket.on("create", ({name,settings}) => {
    const code=makeCode();
    const counts=settings.counts || [0,0,0,0,0];
    const ships=[];
    counts.forEach((count,idx)=>{ for(let k=0;k<count;k++) ships.push({length:idx+1}); });
    const room={
      code, settings:{size:settings.size,mode:settings.mode,specials:settings.specials,counts},
      phase:"waiting",turn:0,winner:null,message:"Warte auf Spieler 2.",
      players:[0,1].map((_,i)=>({socket:null,name:"Spieler "+(i+1),ready:false,ships:[],hits:[],misses:[],specials:{triple:settings.specials,area:settings.specials},queue:[]})),
      hostSocket:socket.id
    };
    room.players[0].socket=socket; room.players[0].name=(name||"Spieler 1").slice(0,24);
    room.players[0].queue=ships;
    rooms.set(code,room); socket.data.room=code; socket.data.player=0;
    socket.emit("joined",{code,player:0}); emitRoom(room);
  });
  socket.on("join", ({code,name}) => {
    const room=rooms.get((code||"").toUpperCase());
    if(!room) return fail(socket,"Spiel nicht gefunden. Prüfe den Einladungscode.");
    if(room.players[1].socket) return fail(socket,"Dieses Spiel ist bereits voll.");
    room.players[1].socket=socket; room.players[1].name=(name||"Spieler 2").slice(0,24);
    room.phase="placing"; room.message="Beide Spieler platzieren jetzt ihre Schiffe.";
    const counts=room.settings.counts;
    counts.forEach((count,idx)=>{for(let k=0;k<count;k++) room.players[1].queue.push({length:idx+1});});
    socket.data.room=room.code; socket.data.player=1;
    socket.emit("joined",{code:room.code,player:1}); emitRoom(room);
  });
  socket.on("place", ({r,c,dir}) => {
    const room=rooms.get(socket.data.room), p=socket.data.player;
    if(!room || room.phase!=="placing") return;
    const me=room.players[p], item=me.queue[0], n=room.settings.size;
    if(!item) return;
    const cells=cellsFor(r,c,item.length,dir,n);
    if(!cells) return fail(socket,"Dieses Schiff passt dort nicht vollständig aufs Spielfeld.");
    const occupied=new Set(me.ships.flatMap(s=>s.cells));
    if(cells.some(x=>occupied.has(x))) return fail(socket,"Schiffe dürfen sich nicht überlappen.");
    me.ships.push({length:item.length,dir,cells}); me.queue.shift();
    if(me.queue.length===0) me.ready=true;
    if(room.players.every(x=>x.ready)){
      room.phase="playing"; room.turn=0; room.message="Alle Schiffe liegen. Spieler 1 beginnt.";
    } else room.message=me.queue.length ? `Schiff platziert. Noch ${me.queue.length} Schiff(e).` : "Deine Flotte ist bereit. Warte auf den anderen Spieler.";
    emitRoom(room);
  });
  socket.on("attack", ({r,c,type}) => {
    const room=rooms.get(socket.data.room), p=socket.data.player;
    if(!room || room.phase!=="playing" || room.turn!==p || room.winner!==null) return;
    const n=room.settings.size, me=room.players[p], enemy=room.players[1-p];
    let targets=[];
    if(type==="triple"){
      if(me.specials.triple<=0) return fail(socket,"Keine 3er-Angriffe mehr übrig.");
      me.specials.triple--;
      for(let j=0;j<3;j++){const cc=c+j-1;if(cc>=0&&cc<n)targets.push(`${r},${cc}`);}
    } else if(type==="area"){
      if(me.specials.area<=0) return fail(socket,"Keine 2×2-Angriffe mehr übrig.");
      me.specials.area--;
      for(let dr=0;dr<2;dr++) for(let dc=0;dc<2;dc++){if(r+dr<n&&c+dc<n)targets.push(`${r+dr},${c+dc}`);}
    } else targets=[`${r},${c}`];
    targets=[...new Set(targets)].filter(x=>!enemy.hits.includes(x)&&!enemy.misses.includes(x));
    if(!targets.length) return fail(socket,"Dort wurde bereits geschossen.");
    const occupied=new Set(enemy.ships.flatMap(s=>s.cells));
    targets.forEach(x=>{ if(occupied.has(x)) enemy.hits.push(x); else enemy.misses.push(x); });
    const total=enemy.ships.reduce((a,s)=>a+s.cells.length,0);
    if(enemy.hits.length>=total){room.winner=p;room.phase="finished";room.message=`${me.name} hat gewonnen!`;}
    else {
      const gotHit=targets.some(x=>occupied.has(x));
      room.message=gotHit?"Treffer!":"Wasser.";
      if(room.settings.mode==="hit" && gotHit) room.turn=p;
      else room.turn=1-p;
    }
    emitRoom(room);
  });
  socket.on("disconnect",()=>{
    const room=rooms.get(socket.data.room);
    if(room){room.message="Ein Spieler hat die Verbindung getrennt. Bei erneutem Öffnen des Links kann er wieder beitreten.";emitRoom(room);}
  });
});

const port=process.env.PORT||3000;
server.listen(port,()=>console.log("Schifferl Versenken läuft auf "+port));
