const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static(path.join(__dirname, 'public')));

let players = {};
let iceWalls = []; 
let laserBeams = []; 
const MAP_SIZE = 600; 
let poisonCircle = { x: 300, y: 300, r: 280 }; 

let items = []; 
let itemCounter = 0;
let cdBuffSpawnTimer = 300;
let cdBuffSpawnedThisGame = false; // 冷卻減半增益每局只生成一次

// 🎯 遊戲流程狀態控制
let gameStateStatus = "LOBBY"; 
let winnerMessage = "";
let countdownToLobby = 0;

// 自動維護房主 ID
function getRoomMasterId() {
    let ids = Object.keys(players);
    return ids.length > 0 ? ids[0] : null; // 第一個連線的就是房主
}

io.on('connection', (socket) => {
    console.log(`玩家連線: ${socket.id}`);

    players[socket.id] = {
        id: socket.id,
        name: `玩家_${socket.id.substring(0, 4)}`,
        x: 300,
        y: 300,
        vx: 0, vy: 0, angle: 0, 
        pushVx: 0, pushVy: 0, 
        color: '#' + Math.floor(Math.random()*16777215).toString(16).padStart(6, '0'), 
        hp: 100,
        isReady: false,
        // 中途加入（遊戲進行/結算中）先觀戰，下一局 startGame 才參戰
        isAlive: gameStateStatus === "LOBBY",
        isSpectator: gameStateStatus !== "LOBBY",
        pushCD: 0,       
        
        skillType: 1,       
        isDashing: false,   
        dashTicks: 0,
        isCharging: false,  
        chargeTicks: 0,
        skillCD: 0,         
        skillMaxCD: 90,

        freezeTicks: 0, webTicks: 0, reverseTicks: 0, giantTicks: 0, tinyTicks: 0, hasFastCD: false
    };

    // 發送當前狀態與最新的房主是誰
    socket.emit('gameStateChange', { status: gameStateStatus, winner: winnerMessage, masterId: getRoomMasterId() });
    if (players[socket.id].isSpectator) socket.emit('chatMessage', '👀 遊戲進行中，你先觀戰，下一局自動加入！');
    io.emit('currentPlayers', players);

    // 處理大廳「準備 / 開始遊戲」按鈕點擊
    socket.on('playerToggleReady', () => {
        if (gameStateStatus !== "LOBBY" || !players[socket.id]) return;
        
        let masterId = getRoomMasterId();
        
        if (socket.id === masterId) {
            // 如果是房主，點擊按鈕代表要「開始遊戲」
            // 檢查是否除了房主以外的所有人都準備好了
            let allPlayers = Object.values(players);
            let otherPlayers = allPlayers.filter(p => p.id !== masterId);
            let allOthersReady = otherPlayers.every(p => p.isReady);
            
            if (allOthersReady && allPlayers.length >= 1) {
                startGame();
            }
        } else {
            // 如果是一般玩家，點擊切換準備狀態
            players[socket.id].isReady = !players[socket.id].isReady;
            io.emit('currentPlayers', players);
        }
    });

    socket.on('chooseSkill', (skillNum) => {
        if (!players[socket.id]) return;
        const cdMap = { 1: 90, 2: 180, 3: 240, 4: 150 };
        let n = parseInt(skillNum);
        if (!cdMap[n]) return; // 非法技能編號直接忽略，避免冷卻變 undefined
        players[socket.id].skillType = n;
        players[socket.id].skillMaxCD = players[socket.id].hasFastCD ? cdMap[n] / 2 : cdMap[n];
    });

    socket.on('playerMove', (moveData) => {
        if (gameStateStatus !== "INGAME" || !players[socket.id]) return;
        let p = players[socket.id];
        if (!p.isAlive || p.isDashing || p.isCharging || p.freezeTicks > 0) return; 

        if (!moveData || typeof moveData !== 'object') return;
        let mx = Number(moveData.vx); let my = Number(moveData.vy);
        if (!Number.isFinite(mx) || !Number.isFinite(my)) return;
        let len = Math.hypot(mx, my);
        if (len > 1) { mx /= len; my /= len; } // 向量長度上限 1，擋超高速
        if (p.reverseTicks > 0) { mx = -mx; my = -my; }
        p.vx = mx; p.vy = my;
        if (mx !== 0 || my !== 0) p.angle = Math.atan2(my, mx);
    });

    // 🛠️ 這裡修正了原先崩潰的 Bug (確實定義 let p)
    socket.on('playerMoveEnd', () => {
        let p = players[socket.id];
        if (p && !p.isDashing) {
            p.vx = 0; 
            p.vy = 0;
        }
    });

    socket.on('playerAction', (action) => {
        if (gameStateStatus !== "INGAME" || !players[socket.id]) return;
        if (!action || typeof action !== 'object' || typeof action.type !== 'string') return;
        let attacker = players[socket.id];
        if (!attacker.isAlive || attacker.freezeTicks > 0) return; 

        if (action.type === 'push' && !attacker.isDashing && !attacker.isCharging && attacker.pushCD <= 0) {
            attacker.pushCD = 15; // 推人冷卻 0.5 秒（30fps），避免無限連推
            const PUSH_RANGE = 60; let baseForce = 25; 
            io.emit('visualPush', { id: socket.id, x: attacker.x, y: attacker.y, angle: attacker.angle });

            Object.keys(players).forEach(targetId => {
                if (targetId === socket.id) return; 
                let target = players[targetId];
                if (!target.isAlive) return;

                let dx = target.x - attacker.x; let dy = target.y - attacker.y;
                let dist = Math.sqrt(dx * dx + dy * dy);
                if (dist <= PUSH_RANGE) {
                    let angleToTarget = Math.atan2(dy, dx);
                    let angleDiff = Math.atan2(Math.sin(angleToTarget - attacker.angle), Math.cos(angleToTarget - attacker.angle));
                    if (Math.abs(angleDiff) <= Math.PI / 4) {
                        let forceModifier = 1;
                        if (target.giantTicks > 0) forceModifier *= 0.8; 
                        if (target.tinyTicks > 0) forceModifier *= 1.4;  
                        target.pushVx = Math.cos(angleToTarget) * baseForce * forceModifier;
                        target.pushVy = Math.sin(angleToTarget) * baseForce * forceModifier;
                    }
                }
            });
        }

        if (action.type === 'useSkill' && attacker.skillCD <= 0 && !attacker.isDashing && !attacker.isCharging) {
            if (attacker.skillType === 1) {
                attacker.isDashing = true; attacker.dashTicks = 6; 
                attacker.vx = Math.cos(attacker.angle) * 3.5; attacker.vy = Math.sin(attacker.angle) * 3.5;
                attacker.skillCD = attacker.skillMaxCD;
                io.emit('skillFX', { fx: 'dash', x: attacker.x, y: attacker.y, angle: attacker.angle });
            }
            else if (attacker.skillType === 2) {
                const WALL_RADIUS = 20; let wallVx = Math.cos(attacker.angle) * 8; let wallVy = Math.sin(attacker.angle) * 8;
                let perpAngle = attacker.angle + Math.PI / 2;
                let spawnStartX = attacker.x + Math.cos(attacker.angle) * 36; let spawnStartY = attacker.y + Math.sin(attacker.angle) * 36;

                for (let i = -2; i <= 2; i++) {
                    let offsetDist = i * 35; 
                    let startX = spawnStartX + Math.cos(perpAngle) * offsetDist; let startY = spawnStartY + Math.sin(perpAngle) * offsetDist;
                    startX = Math.max(WALL_RADIUS, Math.min(MAP_SIZE - WALL_RADIUS, startX)); startY = Math.max(WALL_RADIUS, Math.min(MAP_SIZE - WALL_RADIUS, startY));
                    iceWalls.push({ x: startX, y: startY, vx: wallVx, vy: wallVy, r: WALL_RADIUS, timer: 20, ownerId: socket.id });

                    Object.keys(players).forEach(targetId => {
                        if (targetId === socket.id) return;
                        let target = players[targetId]; if(!target.isAlive) return;
                        let tDist = Math.sqrt(Math.pow(target.x - startX, 2) + Math.pow(target.y - startY, 2));
                        if (tDist < 35) { 
                            target.pushVx = Math.cos(attacker.angle) * 30; target.pushVy = Math.sin(attacker.angle) * 30;
                        }
                    });
                }
                attacker.skillCD = attacker.skillMaxCD;
                io.emit('skillFX', { fx: 'ice', x: attacker.x, y: attacker.y, angle: attacker.angle });
            }
            else if (attacker.skillType === 3) {
                attacker.isCharging = true; attacker.chargeTicks = 30; attacker.vx = 0; attacker.vy = 0; 
                attacker.skillCD = attacker.skillMaxCD;
            }
            else if (attacker.skillType === 4) {
                const WAVE_RANGE = 75; const WAVE_FORCE = 35;
                Object.keys(players).forEach(targetId => {
                    if (targetId === socket.id) return;
                    let target = players[targetId]; if(!target.isAlive) return;
                    let dist = Math.sqrt(Math.pow(target.x - attacker.x, 2) + Math.pow(target.y - attacker.y, 2));
                    if (dist <= WAVE_RANGE) {
                        let hitAngle = Math.atan2(target.y - attacker.y, target.x - attacker.x);
                        let forceModifier = target.giantTicks > 0 ? 0.8 : (target.tinyTicks > 0 ? 1.4 : 1);
                        target.pushVx = Math.cos(hitAngle) * WAVE_FORCE * forceModifier;
                        target.pushVy = Math.sin(hitAngle) * WAVE_FORCE * forceModifier;
                    }
                });
                attacker.skillCD = attacker.skillMaxCD;
                io.emit('skillFX', { fx: 'wave', x: attacker.x, y: attacker.y, angle: attacker.angle });
            }
        }
    });

    socket.on('disconnect', () => {
        delete players[socket.id];
        // 房主斷線的話，通知大廳更新按鈕狀態
        io.emit('gameStateChange', { status: gameStateStatus, winner: winnerMessage, masterId: getRoomMasterId() });
        io.emit('playerDisconnected', socket.id);
        if (gameStateStatus === "INGAME") checkGameEndCondition();
    });
});

function startGame() {
    gameStateStatus = "INGAME";
    poisonCircle = { x: 300, y: 300, r: 280 }; 
    iceWalls = []; laserBeams = []; items = [];
    cdBuffSpawnTimer = 300;
    cdBuffSpawnedThisGame = false;

    Object.keys(players).forEach(id => {
        let p = players[id];
        p.x = 150 + Math.random() * 300;
        p.y = 150 + Math.random() * 300;
        p.hp = 100;
        p.isAlive = true;
        p.isSpectator = false;
        p.pushCD = 0;
        p.isDashing = false; p.isCharging = false;
        p.freezeTicks = 0; p.webTicks = 0; p.reverseTicks = 0; p.giantTicks = 0; p.tinyTicks = 0; p.hasFastCD = false;
        p.skillCD = 0;
        const cdMap = { 1: 90, 2: 180, 3: 240, 4: 150 };
        p.skillMaxCD = cdMap[p.skillType];
    });

    io.emit('gameStateChange', { status: gameStateStatus, winner: "", masterId: getRoomMasterId() });
    io.emit('chatMessage', "⚔️ 戰鬥開始！把所有人推入毒圈淘汰吧！");

    for(let i=0; i<3; i++) spawnRandomItem('trap', Math.floor(Math.random()*3) + 1);
    for(let i=0; i<2; i++) spawnRandomItem('buff', Math.floor(Math.random()*2) + 1);
}

function checkGameEndCondition() {
    if (gameStateStatus !== "INGAME") return;
    let alivePlayers = Object.values(players).filter(p => p.isAlive);
    
    if (alivePlayers.length === 1) {
        gameStateStatus = "GAMEOVER";
        winnerMessage = `👑 恭喜玩家【${alivePlayers[0].name}】獲得最終勝利！`;
        countdownToLobby = 150; 
        io.emit('gameStateChange', { status: gameStateStatus, winner: winnerMessage, masterId: getRoomMasterId() });
    } else if (alivePlayers.length === 0) {
        gameStateStatus = "GAMEOVER";
        winnerMessage = "🤝 兩敗俱傷！本次對決沒有贏家！";
        countdownToLobby = 150;
        io.emit('gameStateChange', { status: gameStateStatus, winner: winnerMessage, masterId: getRoomMasterId() });
    }
}

function spawnRandomItem(type, subType, isActive = true) {
    items.push({ id: itemCounter++, x: 100 + Math.random() * 400, y: 100 + Math.random() * 400, type: type, subType: subType, active: isActive, spawnDelay: isActive ? 0 : 90 });
}

// 遊戲主迴圈
setInterval(() => {
    if (gameStateStatus === "LOBBY") {
        io.emit('gameUpdate', { players, poisonCircle, iceWalls, laserBeams, items, masterId: getRoomMasterId() });
        return;
    }

    if (gameStateStatus === "GAMEOVER") {
        countdownToLobby--;
        if (countdownToLobby <= 0) {
            gameStateStatus = "LOBBY";
            Object.keys(players).forEach(id => { players[id].isReady = false; players[id].isAlive = true; players[id].isSpectator = false; });
            io.emit('gameStateChange', { status: gameStateStatus, winner: "", masterId: getRoomMasterId() });
            io.emit('chatMessage', "歡迎回到大廳！請進行準備。");
        }
        io.emit('gameUpdate', { players, poisonCircle, iceWalls, laserBeams, items, masterId: getRoomMasterId() });
        return;
    }

    if (poisonCircle.r > 50) poisonCircle.r -= 0.055; // 280→50 約 140 秒縮完（原約 192 秒）

    if (items.filter(it => it.subType !== 3).length < 4 && Math.random() < 0.01) {
        let rType = Math.random() > 0.5 ? 'trap' : 'buff';
        let rSub = rType === 'trap' ? Math.floor(Math.random()*3)+1 : Math.floor(Math.random()*2)+1;
        spawnRandomItem(rType, rSub);
    }

    if (!cdBuffSpawnedThisGame) {
        cdBuffSpawnTimer--;
        if (cdBuffSpawnTimer === 90) {
            io.emit('chatMessage', '⚠️ 警告：神級技能冷卻減半增益即將在 3 秒後於地圖中心實體化！快去爭奪！');
            spawnRandomItem('buff', 3, false);
            cdBuffSpawnedThisGame = true; // 每局只生成一次，不再重生疊加
        }
    }

    items.forEach(it => { if (!it.active) { it.spawnDelay--; if (it.spawnDelay <= 0) it.active = true; } });

    for (let i = iceWalls.length - 1; i >= 0; i--) {
        iceWalls[i].timer--; iceWalls[i].x += iceWalls[i].vx; iceWalls[i].y += iceWalls[i].vy;
        if (iceWalls[i].timer <= 0) iceWalls.splice(i, 1);
    }
    for (let i = laserBeams.length - 1; i >= 0; i--) {
        laserBeams[i].timer--; if (laserBeams[i].timer <= 0) laserBeams.splice(i, 1);
    }

    Object.keys(players).forEach(id => {
        let p = players[id];
        if (!p.isAlive) return; 

        if (p.freezeTicks > 0) p.freezeTicks--;
        if (p.webTicks > 0) p.webTicks--;
        if (p.reverseTicks > 0) p.reverseTicks--;
        if (p.giantTicks > 0) p.giantTicks--;
        if (p.tinyTicks > 0) p.tinyTicks--;
        if (p.skillCD > 0) p.skillCD--;
        if (p.pushCD > 0) p.pushCD--;

        let speedMultiplier = 1;
        if (p.freezeTicks > 0) speedMultiplier = 0;      
        else if (p.webTicks > 0) speedMultiplier *= 0.3;  
        if (p.giantTicks > 0) speedMultiplier *= 0.75;    
        if (p.tinyTicks > 0) speedMultiplier *= 1.3;     

        if (p.isDashing) {
            p.dashTicks--;
            if (p.dashTicks <= 0) { p.isDashing = false; p.vx = 0; p.vy = 0; }
        }

        if (p.isCharging) {
            p.chargeTicks--;
            if (p.chargeTicks <= 0) {
                p.isCharging = false;
                laserBeams.push({ x: p.x, y: p.y, angle: p.angle, timer: 5 });
                io.emit('skillFX', { fx: 'laser', x: p.x, y: p.y, angle: p.angle });
                Object.keys(players).forEach(targetId => {
                    if (targetId === id) return;
                    let target = players[targetId]; if(!target.isAlive) return;
                    let dx = target.x - p.x; let dy = target.y - p.y;
                    let distToTarget = Math.sqrt(dx*dx + dy*dy);
                    let angleDiff = Math.atan2(Math.sin(Math.atan2(dy, dx) - p.angle), Math.cos(Math.atan2(dy, dx) - p.angle));

                    if (Math.abs(angleDiff) < 0.12 && distToTarget < 500) {
                        let modifier = target.giantTicks > 0 ? 0.8 : (target.tinyTicks > 0 ? 1.4 : 1);
                        target.pushVx = Math.cos(p.angle) * 55 * modifier;
                        target.pushVy = Math.sin(p.angle) * 55 * modifier;
                    }
                });
            }
        }

        p.x += p.vx * 4 * speedMultiplier + p.pushVx;
        p.y += p.vy * 4 * speedMultiplier + p.pushVy;

        for (let i = items.length - 1; i >= 0; i--) {
            let it = items[i]; if (!it.active) continue;
            if (Math.sqrt(Math.pow(p.x - it.x, 2) + Math.pow(p.y - it.y, 2)) < 25) { 
                if (it.type === 'trap') {
                    if (it.subType === 1) p.freezeTicks = 60;   
                    if (it.subType === 2) p.webTicks = 90;      
                    if (it.subType === 3) p.reverseTicks = 150; 
                } else if (it.type === 'buff') {
                    if (it.subType === 1) { p.giantTicks = 240; p.tinyTicks = 0; } 
                    if (it.subType === 2) { p.tinyTicks = 240; p.giantTicks = 0; }  
                    if (it.subType === 3) { if (!p.hasFastCD) { p.hasFastCD = true; p.skillMaxCD /= 2; } io.emit('chatMessage', `🎉 玩家【${p.name}】奪得了全場唯一的冷卻減半增益！`); }
                }
                items.splice(i, 1); 
            }
        }

        iceWalls.forEach(wall => {
            if (wall.ownerId === id && wall.timer > 15) return;
            let dx = p.x - wall.x; let dy = p.y - wall.y;
            if (Math.sqrt(dx*dx + dy*dy) < 35) { 
                let pushAngle = Math.atan2(dy, dx);
                p.x = wall.x + Math.cos(pushAngle) * 35; p.y = wall.y + Math.sin(pushAngle) * 35;
                p.pushVx = (wall.vx / Math.sqrt(wall.vx*wall.vx + wall.vy*wall.vy)) * 15;
                p.pushVy = (wall.vy / Math.sqrt(wall.vx*wall.vx + wall.vy*wall.vy)) * 15;
            }
        });

        p.pushVx *= 0.85; p.pushVy *= 0.85;
        if (Math.abs(p.pushVx) < 0.1) p.pushVx = 0;
        if (Math.abs(p.pushVy) < 0.1) p.pushVy = 0;

        p.x = Math.max(15, Math.min(MAP_SIZE - 15, p.x));
        p.y = Math.max(15, Math.min(MAP_SIZE - 15, p.y));

        if (p.isDashing) {
            Object.keys(players).forEach(targetId => {
                if (targetId === id) return;
                let target = players[targetId]; if(!target.isAlive) return;
                let dx = target.x - p.x; let dy = target.y - p.y;
                if (Math.sqrt(dx * dx + dy * dy) < 30) {
                    let modifier = target.giantTicks > 0 ? 0.8 : (target.tinyTicks > 0 ? 1.4 : 1);
                    target.pushVx = Math.cos(Math.atan2(dy, dx)) * 45 * modifier;
                    target.pushVy = Math.sin(Math.atan2(dy, dx)) * 45 * modifier;
                }
            });
        }

        let dist = Math.sqrt(Math.pow(p.x - poisonCircle.x, 2) + Math.pow(p.y - poisonCircle.y, 2));
        if (dist > poisonCircle.r) {
            p.hp -= p.giantTicks > 0 ? 0.33 : 0.5; 
            if (p.hp <= 0) {
                p.hp = 0;
                p.isAlive = false; 
                io.emit('chatMessage', `💀 玩家【${p.name}】在毒圈中被無情淘汰了！`);
                checkGameEndCondition(); 
            }
        }
    });

    io.emit('gameUpdate', { players, poisonCircle, iceWalls, laserBeams, items, masterId: getRoomMasterId() });
}, 1000 / 30);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => { console.log(`伺服器運行於 port ${PORT}`); });