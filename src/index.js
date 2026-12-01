import 'dotenv/config';
import {createServer} from 'node:http';
import {Client,GatewayIntentBits,EmbedBuilder,ActionRowBuilder,ButtonBuilder,ButtonStyle,Events,PermissionFlagsBits,ActivityType,ModalBuilder,TextInputBuilder,TextInputStyle,ContainerBuilder,TextDisplayBuilder,MessageFlags,StringSelectMenuBuilder,StringSelectMenuOptionBuilder} from 'discord.js';
import {GameDig} from 'gamedig';
import {slashCommands} from './commands.js';
import {createWipeBoard, nextWipe, wipeServer} from './wipe-board.js';

if(!process.env.DISCORD_TOKEN) throw new Error('Не задано DISCORD_TOKEN');
const brand=process.env.BRAND_NAME||'DeadLockRust';
const configuredColor=(process.env.BRAND_COLOR||'').trim().replace(/^#/,'');
const color=/^[0-9a-f]{6}$/i.test(configuredColor)?parseInt(configuredColor,16):0xf446cb;
const serverInDevelopment='Сервер в разработке';
const rustEnabled=process.env.RUST_SERVER_ENABLED==='true';
const rustHost=process.env.RUST_HOST?.trim();
const connectPort=process.env.RUST_CONNECT_PORT?.trim();
const queryPort=process.env.RUST_QUERY_PORT?.trim();
const connectAddress=rustHost&&connectPort?`${rustHost}:${connectPort}`:'';
const apiSecret=process.env.RUST_API_SECRET;
const apiBase=(process.env.RUST_API_URL||'').replace(/\/$/,'');
if(rustEnabled&&(apiBase||apiSecret)&&(!apiSecret||apiSecret.length<32)){
 throw new Error('Задайте RUST_API_SECRET длиной от 32 символов для API плагина.');
}
const client=new Client({intents:[GatewayIntentBits.Guilds]});
const wipeBoard=createWipeBoard(client,color);
const votes=new Map(), localLinks=new Map();
const pendingClaims=[];
const startedAt=new Date();
let pushedServerState=null, ideaChannelId=process.env.IDEAS_CHANNEL_ID||'';

// Railway выдаёт PORT автоматически и проверяет HTTP endpoint перед активацией deploy.
const healthServer=createServer((req,res)=>{
 if(req.url==='/ingest'&&req.method==='POST'){
  if(!rustEnabled||!apiSecret){res.writeHead(503);return res.end(serverInDevelopment);}
  if(req.headers['x-deadlockrust-secret']!==apiSecret){res.writeHead(401);return res.end('unauthorized');}
  let body='';req.on('data',chunk=>{if(body.length<5000000)body+=chunk;});req.on('end',()=>{try{const data=JSON.parse(body);pushedServerState={...data,receivedAt:Date.now()};for(const [discordId,steamId] of Object.entries(data.links||{}))localLinks.set(discordId,String(steamId));const claims=pendingClaims.splice(0);console.log(`Ingest: игрок=${data.players}/${data.maxPlayers} статистик=${Array.isArray(data.stats)?data.stats.length:0} кодов=${Object.keys(data.codes||{}).length} привязок=${Object.keys(data.links||{}).length}`);res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify({claims}));}catch{res.writeHead(400);res.end('invalid json');}});return;
 }
 if(req.url!=='/'&&req.url!=='/health'){res.writeHead(404);return res.end('not found');}
 const ready=client.isReady();
 res.writeHead(ready?200:503,{'Content-Type':'application/json; charset=utf-8'});
 res.end(JSON.stringify({status:ready?'ok':'starting',service:'deadlockrust-discord-bot',discord:ready,startedAt:startedAt.toISOString()}));
});
healthServer.listen(Number(process.env.PORT||3000),'0.0.0.0',()=>console.log(`Health server: 0.0.0.0:${process.env.PORT||3000}`));

async function api(path,options={}){
 if(!apiBase) throw new Error('Нет свежих данных от игрового сервера (push не поступал), а RUST_API_URL не задан.');
 let response;
 try { response=await fetch(`${apiBase}${path}`,{...options,signal:options.signal||AbortSignal.timeout(8000),headers:{'Content-Type':'application/json','X-DeadLockRust-Secret':apiSecret,...options.headers}}); }
 catch { throw new Error('Нет связи с API игрового сервера. Проверьте RUST_API_URL и порт 28110.'); }
 const body=await response.json().catch(()=>({}));
 if(!response.ok) throw new Error(body.error||`API ${response.status}`);
 return body;
}
function freshStats(){return pushedServerState&&Date.now()-pushedServerState.receivedAt<120000&&Array.isArray(pushedServerState.stats);}
async function statsForDiscord(discordId){
 if(freshStats()){const steamId=localLinks.get(discordId)||String((pushedServerState.links||{})[discordId]||'');const player=pushedServerState.stats.find(p=>String(p.steamId)===steamId);if(player)return player;if(!steamId)throw new Error('Steam ID не привязан. Получите код командой /link в игре.');}
 return api(`/api/stats/discord/${discordId}`);
}
async function topFromSource(category,limit){
 if(freshStats()){const value=p=>category==='kd'?(p.deaths?p.kills/p.deaths:p.kills):category==='playtime'?p.playtimeSeconds:category==='farm'?p.totalFarm:category==='raids'?p.totalRaids:category==='kills'?p.kills:p.score;const label=(p,v)=>category==='playtime'?`${Math.floor(v/86400)}д ${Math.floor(v%86400/3600)}ч ${Math.floor(v%3600/60)}м`:category==='kd'||category==='score'?Number(v).toFixed(2):Number(v).toLocaleString('ru-RU');return{players:[...pushedServerState.stats].sort((a,b)=>value(b)-value(a)).slice(0,limit).map(p=>({...p,value:value(p),valueLabel:label(p,value(p))}))};}
 return api(`/api/top?category=${encodeURIComponent(category)}&limit=${limit}`);
}
async function claimSteam(code,discordId){
 if(freshStats()&&pushedServerState.codes&&pushedServerState.codes[code]){const entry=pushedServerState.codes[code],steamId=String(entry.steamId||entry.SteamId),expiresAt=Number(entry.expiresAt||entry.ExpiresAt||0);if(expiresAt&&expiresAt<Math.floor(Date.now()/1000))throw new Error('Код истёк. Создайте новый командой /link в игре.');const player=pushedServerState.stats.find(p=>String(p.steamId)===steamId);localLinks.set(discordId,steamId);pendingClaims.push({code,discordId});delete pushedServerState.codes[code];return{name:player?.name||steamId,steamId};}
 return api('/api/link/claim',{method:'POST',body:JSON.stringify({code,discordId})});
}
async function queryServer(){
 if(!rustEnabled)return{online:false,name:brand,inDevelopment:true};
 if(pushedServerState&&Date.now()-pushedServerState.receivedAt<45000){
  const s=pushedServerState;
  return{online:true,name:s.name||brand,map:s.map||'Procedural Map',players:Number(s.players||0),max:Number(s.maxPlayers||0),joining:Number(s.joining||0),sleepers:Number(s.sleepers||0),ping:null,connect:s.connect||connectAddress,source:`${brand} Live`};
 }
 if(rustHost&&queryPort){
  try{
   const s=await GameDig.query({type:'rust',host:rustHost,port:Number(queryPort),maxAttempts:2,socketTimeout:4000});
   return{online:true,name:s.name||brand,map:s.map||'—',players:Number(s.numplayers??s.players?.length??0),max:Number(s.maxplayers||0),ping:s.ping,connect:connectAddress,source:'Live Query'};
  }catch(e){console.warn(`Прямой Query недоступен: ${e.message}; пробую GameMonitoring`);}
 }
 if(process.env.GAMEMONITORING_SERVER_ID){
  try{
   const base=(process.env.GAMEMONITORING_API_BASE||'https://api.gamemonitoring.ru').replace(/\/$/,'');
   const response=await fetch(`${base}/servers/${encodeURIComponent(process.env.GAMEMONITORING_SERVER_ID)}`,{signal:AbortSignal.timeout(5000)});
   if(!response.ok)throw new Error(`GameMonitoring ${response.status}`);
   const json=await response.json(),s=json.response||json;
   return{online:Boolean(s.status),name:s.name||brand,map:s.map||s.map_name||'—',players:Number(s.numplayers||0),max:Number(s.maxplayers||0),ping:null,connect:s.connect||(s.ip&&s.port?`${s.ip}:${s.port}`:connectAddress),source:'GameMonitoring (резерв)'};
  }catch(e){console.warn(`GameMonitoring недоступен: ${e.message}`);}
 }
 return{online:false,name:brand,map:'—',players:0,max:0,ping:null};
}
async function statusEmbed(){
 const s=await queryServer();
 if(s.inDevelopment)return new EmbedBuilder().setColor(color).setTitle(brand).setDescription(serverInDevelopment);
 const onlineDescription=s.connect?`Сервер работает\n\`connect ${s.connect}\``:'Сервер работает';
 return new EmbedBuilder().setColor(color).setTitle(`${s.online?'🟢':'🔴'} ${s.name}`).setDescription(s.online?onlineDescription:'Сервер сейчас недоступен').addFields({name:'Онлайн',value:`${s.players}/${s.max}`,inline:true},{name:'Карта',value:s.map||'—',inline:true},{name:'Пинг',value:s.ping==null?'—':`${s.ping} мс`,inline:true}).setFooter({text:`${brand} • обновлено${s.source?` • ${s.source}`:''}`}).setTimestamp();
}
function menuRows(){return[new ActionRowBuilder().addComponents(
 new ButtonBuilder().setCustomId('dlr_top').setLabel('Топ-5 игроков').setStyle(ButtonStyle.Secondary),
 new ButtonBuilder().setCustomId('dlr_stats').setLabel('Моя статистика').setStyle(ButtonStyle.Secondary))];}
function statsPanel(){return new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(new TextDisplayBuilder().setContent(`### Статистика ${brand}\n${rustEnabled?'Выберите действие ниже.':serverInDevelopment}`)).addActionRowComponents(menuRows()[0]);}
function ideasPanel(){const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('idea_open').setLabel('Предложить идею').setStyle(ButtonStyle.Secondary));return new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(new TextDisplayBuilder().setContent('### Идеи и предложения\nПредложите изменение или новую возможность для сервера. После публикации участники смогут проголосовать.')).addActionRowComponents(row);}
function wipeCal(offset){
 const now=Date.now();
 const msk=new Date(now+3*60*60*1000);
 let y=msk.getUTCFullYear(),m=msk.getUTCMonth()+offset;
 y+=Math.floor(m/12);m=((m%12)+12)%12;
 const MN=['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
 const dim=new Date(Date.UTC(y,m+1,0)).getUTCDate(),lead=(new Date(Date.UTC(y,m,1)).getUTCDay()+6)%7,cells=[];
 for(let i=0;i<lead;i++)cells.push('    ');
 for(let d=1;d<=dim;d++){const wd=new Date(Date.UTC(y,m,d)).getUTCDay();cells.push(wd===wipeServer.weekday?'['+String(d).padStart(2)+']':' '+String(d).padStart(2)+' ');}
 while(cells.length%7)cells.push('    ');
 let grid='';for(let r=0;r<cells.length/7;r++)grid+=cells.slice(r*7,r*7+7).join('')+'\n';
 return{month:MN[m]+' '+y,grid:' Пн  Вт  Ср  Чт  Пт  Сб  Вс\n'+grid.trimEnd(),next:Math.floor(nextWipe(now)/1000)};
}
function infoPanel(){
 const links=[];
 const site=process.env.PROJECT_SITE_URL??'https://deadlockrust.ru';
 if(site)links.push(`[Сайт](${site})`);
 if(process.env.PROJECT_TELEGRAM_URL)links.push(`[Telegram](${process.env.PROJECT_TELEGRAM_URL})`);
 const top=['@everyone',`# ${brand}`,'### Информация о сервере'];
 if(links.length)top.push(links.join(' · '));
 top.push('',`**${wipeServer.name}** · вайп каждую пятницу в ${wipeServer.time} МСК`);
 const connection=!rustEnabled?serverInDevelopment:connectAddress?`\`connect ${connectAddress}\``:'Адрес подключения будет опубликован позже.';
 const bottom=['**Подключение к серверу**',connection];
 if(process.env.RUST_FEATURES)bottom.push('','### Особенности сервера',process.env.RUST_FEATURES);
 return new ContainerBuilder().setAccentColor(color)
  .addTextDisplayComponents(new TextDisplayBuilder().setContent(top.join('\n')))
  .addActionRowComponents(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('wipe_open').setLabel('Календарь вайпов').setStyle(ButtonStyle.Secondary)))
  .addTextDisplayComponents(new TextDisplayBuilder().setContent(bottom.join('\n')));
}
const RULES={
 intro:['## 📌 Общие положения','','> **0.1. Незнание правил не освобождает от ответственности.**','> Подключаясь к серверу **DeadLockRust**, заходя в официальный Discord-сервер или совершая покупки в магазине проекта, вы автоматически соглашаетесь со всеми действующими правилами и обязуетесь их соблюдать.','','Правила проекта разделены на пять разделов: проверки на запрещённое ПО, чат, строительство, игровой процесс и донат. Выберите нужный раздел в меню выше.','','-# Правила действуют для всех игроков без исключений.'].join('\n'),
 checks:['## 🛡 Раздел 1 — Проверки на запрещённое ПО','','**1.1. Обязательное наличие Discord.**','Каждый игрок обязан иметь установленный и рабочий клиент Discord на своём ПК. Telegram, AnyDesk и другие средства связи для вызова на проверку не используются и не принимаются как оправдание.','','**1.2. Время на явку — 3 минуты.**','С момента уведомления о проверке у игрока есть ровно **3 минуты**, чтобы зайти в канал проверки и связаться с сотрудником. Неявка в срок приравнивается к отказу.','> *Наказание: бан за отказ от проверки.*','','**1.3. Запрет на выход с сервера.**','Строго запрещено покидать игровой сервер или закрывать игру во время вызова и процесса проверки без прямого разрешения проверяющего сотрудника.','> *Наказание: бан за уход от проверки.*','','**1.4. Выполнение требований проверяющего.**','Игрок обязан выполнять указания сотрудника: демонстрация экрана, запуск чекеров, показ системных папок. Любой отказ, затягивание времени или скрытие данных расценивается как отказ.','> *Наказание: бан за отказ от проверки.*','','**1.5. Формат и участники проверки.**','Проверка проходит тет-а-тет: проверяемый игрок и назначенный сотрудник. При необходимости со стороны администрации могут присутствовать другие сотрудники проекта. Посторонние лица со стороны игрока запрещены.','','**1.6. Поведение сторон и обжалование.**','Обе стороны обязаны вести себя адекватно. За неадекватное поведение наказание выдаётся по тяжести ситуации. Если сотрудник нарушил порядок проведения проверки, игрок вправе оформить жалобу в Discord, приложив полную видеофиксацию.','','**1.7. Следы запрещённого софта.**','Если при проверке найдены следы использования или удалённых файлов макросов/читов, а также следы программ для очистки системы перед проверкой — модерация вправе выдать бан на проекте.'].join('\n'),
 chat:['## 💬 Раздел 2 — Игровой и голосовой чат','','**2.1. Выдача себя за персонал.**','Запрещено выдавать себя за администратора или модератора проекта, если вы им не являетесь.','> *Наказание: мут / бан.*','','**2.2. Реклама сторонних ресурсов.**','Продвижение любых проектов, ссылок, серверов и сообществ, не связанных с **DeadLockRust**, строго запрещено.','> *Наказание: перманентный мут / бан.*','','**2.3. Флуд и засорение чата.**','Запрещён флуд — отправка одинаковых или однотипных сообщений подряд, а также бессмысленный спам символами.','> *Наказание: временный мут чата.*','','**2.4. Деанон, доксинг и разжигание вражды.**','Запрещены любые проявления нацизма, шовинизма, слив личной IRL-информации игроков и сотрудников, а также доксинг в любом виде.','> *Наказание: перманентный бан на проекте.*','','**2.5. Коммерческая деятельность (RMT).**','Запрещена продажа ресурсов, шкафов и любых игровых ценностей за реальные деньги, а также передача и публикация личных реквизитов для сделок.','> *Наказание: перманентный бан покупателя и продавца.*','','**2.6. Оскорбления администрации.**','Запрещены прямые оскорбления и проявления неуважения в сторону администрации и модерации проекта.','> *Наказание: мут / бан — в зависимости от тяжести.*'].join('\n'),
 building:['## 🏗 Раздел 3 — Строительство','','**3.1. Абьюз строительных и технических лимитов.**','Запрещён намеренный обход и абьюз установленных на сервере лимитов на постройку фундаментов, турелей, электроники и других объектов — для себя или своей команды.','> *Наказание: бан от 3 дней с принудительным удалением объектов, нарушающих лимит.*','','-# Планируйте застройку с учётом лимитов сервера.'].join('\n'),
 gameplay:['## ⚔️ Раздел 4 — Игровой процесс','','**4.1. Игра с читером в команде.**','При обнаружении читера в составе команды в первый раз выдаётся варн всей команде, при повторном нарушении — бан.','> *Наказание: бан всей команды сроком от 3 дней.*','','**4.2. Накрутка статистики и фарм K/D.**','Запрещён фарм очков и K/D путём раскидывания спальных мешков посторонним игрокам под предлогом раздачи ресурсов с их последующим убийством.','> *Наказание: обнуление статистики / бан.*','','**4.3. Прозрачные и полупрозрачные скины.**','Запрещено использование любых прозрачных и полупрозрачных сетов одежды и брони, дающих нечестное визуальное преимущество.','> *Наказание: изъятие скинов / бан при повторном нарушении.*','','**4.4. Атаки на сервер (DDoS).**','Категорически запрещён DDoS сервера, угрозы атаки или содействие в их проведении.','> *Наказание: перманентный бан по IP/HWID без права на разбан.*','','**4.5. Внутриигровой обман (скам).**','Внутриигровой скам — обман на лут при обмене, предательство в игре — **разрешён**. Будьте бдительны.','-# Скам на реальные деньги строго запрещён пунктом 2.5.'].join('\n'),
 donate:['## 💰 Раздел 5 — Донат, товары и услуги','','**5.1. Статус платежей.**','Все совершённые покупки адресуются как добровольные пожертвования на развитие сервера и возврату денежных средств не подлежат.','','**5.2. Привязка к аккаунту и блокировки.**','При покупке товара или услуги на один аккаунт в случае получения блокировки на сервере купленное не переносится на новый аккаунт и не компенсируется.','','**5.3. Утеря доступа к аккаунту.**','При утере данных от аккаунта с приобретённым товаром или услугой перенос и возврат на новый аккаунт не осуществляются без предоставления весомых и неопровержимых доказательств владения.'].join('\n')
};
function rulesPanel(){
 const menu=new StringSelectMenuBuilder().setCustomId('rules_select').setPlaceholder('📖 Выберите раздел правил…').addOptions(
  new StringSelectMenuOptionBuilder().setLabel('Общие положения').setValue('intro').setDescription('Соглашение и базовые принципы проекта').setEmoji('📌'),
  new StringSelectMenuOptionBuilder().setLabel('Проверки на запрещённое ПО').setValue('checks').setDescription('Раздел 1 — регламент проверок').setEmoji('🛡'),
  new StringSelectMenuOptionBuilder().setLabel('Игровой и голосовой чат').setValue('chat').setDescription('Раздел 2 — общение на проекте').setEmoji('💬'),
  new StringSelectMenuOptionBuilder().setLabel('Строительство').setValue('building').setDescription('Раздел 3 — лимиты построек').setEmoji('🏗'),
  new StringSelectMenuOptionBuilder().setLabel('Игровой процесс').setValue('gameplay').setDescription('Раздел 4 — честная игра').setEmoji('⚔️'),
  new StringSelectMenuOptionBuilder().setLabel('Донат и покупки').setValue('donate').setDescription('Раздел 5 — товары и услуги').setEmoji('💰'));
 const b=['@everyone','# 📜 Правила проекта DeadLockRust','',
  '> **0.1. Незнание правил не освобождает от ответственности.**',
  '> Подключаясь к серверу **DeadLockRust**, заходя в официальный Discord или совершая покупки в магазине проекта, вы автоматически соглашаетесь со всеми действующими правилами.','',
  '**Выберите раздел в меню ниже, чтобы ознакомиться с правилами.**'].join('\n');
 return new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(new TextDisplayBuilder().setContent(b)).addActionRowComponents(new ActionRowBuilder().addComponents(menu));
}
function wipeCalendar(offset){
 const c=wipeCal(offset),q=String.fromCharCode(96);
 const b=[`# Вайпы ${wipeServer.name}`,'',`Каждую пятницу в **${wipeServer.time} МСК**`,'','**'+c.month+'**',q+q+q+'\n'+c.grid+'\n'+q+q+q,'',q+'[дата]'+q+' — день вайпа','',`**Ближайший вайп** · <t:${c.next}:D> · <t:${c.next}:R>`].join('\n');
 const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('wipe_nav_'+(offset-1)).setLabel('◀ Пред. месяц').setStyle(ButtonStyle.Secondary),new ButtonBuilder().setCustomId('wipe_nav_'+(offset+1)).setLabel('След. месяц ▶').setStyle(ButtonStyle.Secondary));
 return new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(new TextDisplayBuilder().setContent(b)).addActionRowComponents(row);
}
const fmt=s=>`${Math.floor(s/3600)}ч ${Math.floor(s%3600/60)}м`;
function statsEmbed(p){
 const kd=p.deaths?(p.kills/p.deaths).toFixed(2):p.kills.toFixed(2);
 return new EmbedBuilder().setColor(color).setTitle(p.name).setDescription(`Steam ID: \`${p.steamId}\``).addFields(
 {name:'PVP',value:`Убийств: **${p.kills}**\nСмертей: **${p.deaths}**\nK/D: **${kd}**`,inline:true},
 {name:'Активность',value:`Онлайн: **${fmt(p.playtimeSeconds)}**\nОчки: **${p.score.toFixed(2)}**`,inline:true},
 {name:'Ресурсы',value:`Добыто: **${p.totalFarm.toLocaleString('ru-RU')}**\nВзрывчатки: **${p.totalRaids.toLocaleString('ru-RU')}**`,inline:true},
 {name:'Другое',value:`Ящиков: ${p.cratesOpened}\nБочек: ${p.barrelsDestroyed}\nЖивотных: ${p.animalsKilled}\nNPC: ${p.npcKilled}`}).setFooter({text:brand}).setTimestamp();
}
function replyServerInDevelopment(i){
 return i.reply({content:serverInDevelopment,flags:MessageFlags.Ephemeral});
}
async function myStats(i,id=i.user.id){
 if(!rustEnabled)return replyServerInDevelopment(i);
 try{await i.reply({embeds:[statsEmbed(await statsForDiscord(id))],ephemeral:true});}catch(e){if(!i.replied&&!i.deferred)return i.showModal(linkModal());throw e;}
}
async function top(i,category='score',limit=10){
 if(!rustEnabled)return replyServerInDevelopment(i);
 await i.deferReply({flags:MessageFlags.Ephemeral});
 try{const d=await topFromSource(category,limit),names={kills:'убийствам',kd:'K/D',playtime:'онлайну',farm:'фарму',raids:'рейдам',score:'очкам'};const lines=d.players.map((p,n)=>`**${n+1}.** ${p.name} — **${p.valueLabel}**`).join('\n')||'Данных пока нет.';await i.editReply({embeds:[new EmbedBuilder().setColor(color).setTitle(`Топ-${limit} по ${names[category]||category}`).setDescription(lines).setFooter({text:brand})]});}
 catch(e){await i.editReply({content:`Не удалось получить топ: ${e.message}`});}
}
function linkModal(){return new ModalBuilder().setCustomId('link_modal').setTitle('Привязать Steam ID').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('link_code').setLabel('Код привязки Steam ID').setPlaceholder('Получите код командой /link в игре').setStyle(TextInputStyle.Short).setMinLength(6).setMaxLength(6).setRequired(true)));}
async function linkSteam(i,code){
 if(!rustEnabled)return replyServerInDevelopment(i);
 if(!code)return i.showModal(linkModal());
 await i.deferReply({flags:MessageFlags.Ephemeral});
 const result=await claimSteam(code,i.user.id);
 return i.editReply({content:`Steam-профиль ${result.name} успешно привязан.`});
}
function ideaModal(){return new ModalBuilder().setCustomId('idea_modal').setTitle('Предложить идею').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('idea_text').setLabel('Описание идеи').setPlaceholder('Опишите предложение для сервера').setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true)));}
function ideaRow(up,down){return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('idea_up').setLabel(String(up)).setEmoji('✅').setStyle(ButtonStyle.Secondary),new ButtonBuilder().setCustomId('idea_down').setLabel(String(down)).setEmoji('❌').setStyle(ButtonStyle.Secondary));}
function ideaEmbed(text,userId){const safe=String(text).replace(/```/g,'ʼʼʼ');return new EmbedBuilder().setColor(color).setTitle('Идея').setDescription(`\`\`\`\n${safe}\n\`\`\``).addFields({name:'Создано',value:`<@${userId}>`}).setFooter({text:`${brand} • Голосование`}).setTimestamp();}
async function publishIdea(sourceChannel,text,userId){const channel=ideaChannelId?await client.channels.fetch(ideaChannelId):sourceChannel;if(!channel?.isTextBased())throw new Error('Канал идей недоступен. Администратор должен повторно выполнить /setup-ideas-channel.');const m=await channel.send({embeds:[ideaEmbed(text,userId)],components:[ideaRow(0,0)]});votes.set(m.id,new Map());return m;}

client.once(Events.ClientReady,async c=>{
 console.log(`${brand}: бот запущен как ${c.user.tag}; сборка ${process.env.BOT_BUILD||'dev'}; команд в коде ${slashCommands.length}`);
 try{
  if(process.env.DISCORD_GUILD_ID){const guild=await c.guilds.fetch(process.env.DISCORD_GUILD_ID);await guild.commands.set(slashCommands);console.log(`Команды зарегистрированы на сервере ${guild.name}: ${slashCommands.length}`);}
  else{await c.application.commands.set(slashCommands);console.log(`Глобальные команды зарегистрированы: ${slashCommands.length}`);}
 }catch(e){console.error(`Не удалось зарегистрировать slash-команды: ${e.message}`);}
 const refreshWipes=()=>wipeBoard.refresh().catch(e=>console.warn('Не удалось обновить расписание вайпов:',e.message));
 void refreshWipes();
 setInterval(refreshWipes,60_000).unref();
 const refresh=async()=>{
  const server=await queryServer();
  const presenceText=server.inDevelopment?serverInDevelopment:server.online?`Онлайн ${server.players}/${server.max}`:'Сервер недоступен';
  c.user.setPresence({activities:[{name:presenceText,type:ActivityType.Playing}],status:server.online||server.inDevelopment?'online':'dnd'});
 };
 await refresh();
 setInterval(refresh,Math.max(30,Number(process.env.STATUS_INTERVAL_SECONDS||60))*1000).unref();
});
client.on(Events.InteractionCreate,async i=>{try{
 if(i.isChatInputCommand()){
  if(i.commandName==='setup'){if(!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild))return i.reply({content:'Нужно право «Управлять сервером».',ephemeral:true});const m=await i.channel.send({components:[statsPanel()],flags:MessageFlags.IsComponentsV2});await m.pin().catch(()=>null);return i.reply({content:'Панель статистики опубликована и закреплена.',ephemeral:true});}
  if(i.commandName==='setup-ideas'){const m=await i.channel.send({components:[ideasPanel()],flags:MessageFlags.IsComponentsV2});await m.pin().catch(()=>null);return i.reply({content:'Панель идей опубликована и закреплена в этом канале.',ephemeral:true});}
  if(i.commandName==='setup-ideas-channel'){ideaChannelId=i.channelId;return i.reply({content:'Этот канал назначен для публикации идей.',ephemeral:true});}
  if(i.commandName==='setup-rules'){const m=await i.channel.send({components:[rulesPanel()],flags:MessageFlags.IsComponentsV2,allowedMentions:{parse:['everyone']}});await m.pin().catch(()=>null);return i.reply({content:'Правила опубликованы, @everyone упомянут и сообщение закреплено.',ephemeral:true});}
  if(i.commandName==='setup-info'){const m=await i.channel.send({components:[infoPanel()],flags:MessageFlags.IsComponentsV2,allowedMentions:{parse:['everyone']}});await m.pin().catch(()=>null);return i.reply({content:'Информация опубликована, @everyone упомянут и сообщение закреплено.',ephemeral:true});}
  if(i.commandName==='setup-wipes'){
   if(!i.inGuild()||!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)){
    return i.reply({content:'Нужно право «Управлять сервером».',flags:MessageFlags.Ephemeral});
   }
   if(!i.channel?.isSendable()){
    return i.reply({content:'Запусти команду в текстовом канале расписания.',flags:MessageFlags.Ephemeral});
   }
   await i.deferReply({flags:MessageFlags.Ephemeral});
   const {url,pinned}=await wipeBoard.publish(i.channel);
   const pinStatus=pinned?'Сообщение закреплено.':'Для закрепления выдай боту право «Закреплять сообщения».';
   return i.editReply({content:`[Расписание ${wipeServer.name}](${url}) опубликовано. ${pinStatus}`});
  }
  if(i.commandName==='status'){
   await i.deferReply();
   return i.editReply({embeds:[await statusEmbed()]});
  }
  if(i.commandName==='stats')return myStats(i,i.options.getUser('user')?.id||i.user.id);
  if(i.commandName==='top')return top(i,i.options.getString('category'));
  if(i.commandName==='link')return await linkSteam(i,i.options.getString('code'));
  if(i.commandName==='idea'){await publishIdea(i.channel,i.options.getString('text'),i.user.id);return i.reply({content:'Идея опубликована в назначенном канале.',ephemeral:true});}
 }
 if(i.isButton()){
  if(i.customId==='dlr_stats')return myStats(i);
  if(i.customId==='dlr_top')return top(i,'score',5);
  if(i.customId==='idea_open')return i.showModal(ideaModal());
  if(i.customId==='wipe_open')return i.reply({components:[wipeCalendar(0)],flags:MessageFlags.IsComponentsV2|MessageFlags.Ephemeral});
  if(i.customId.startsWith('wipe_nav_'))return i.update({components:[wipeCalendar(parseInt(i.customId.slice(9))||0)]});
  if(i.customId.startsWith('idea_')){const map=votes.get(i.message.id)||new Map(),choice=i.customId==='idea_up'?'up':'down';map.set(i.user.id,choice);votes.set(i.message.id,map);let up=0,down=0;for(const v of map.values())v==='up'?up++:down++;return i.update({components:[ideaRow(up,down)]});}
 }
 if(i.isStringSelectMenu()&&i.customId==='rules_select'){const text=RULES[i.values[0]];if(!text)return i.reply({content:'Раздел не найден.',ephemeral:true});return i.reply({components:[new ContainerBuilder().setAccentColor(color).addTextDisplayComponents(new TextDisplayBuilder().setContent(text))],flags:MessageFlags.IsComponentsV2|MessageFlags.Ephemeral});}
 if(i.isModalSubmit()){
  if(i.customId==='link_modal')return await linkSteam(i,i.fields.getTextInputValue('link_code'));
  if(i.customId==='idea_modal'){await publishIdea(i.channel,i.fields.getTextInputValue('idea_text'),i.user.id);return i.reply({content:'Идея опубликована в назначенном канале.',ephemeral:true});}
 }
}catch(e){console.error(e);const p={content:`Ошибка: ${e.message}`,ephemeral:true};if(i.deferred&&!i.replied)await i.editReply({content:p.content}).catch(()=>null);else if(i.replied||i.deferred)await i.followUp(p).catch(()=>null);else await i.reply(p).catch(()=>null);}});
client.login(process.env.DISCORD_TOKEN);

async function shutdown(signal){console.log(`${signal}: корректное завершение`);healthServer.close();client.destroy();process.exit(0);}
process.once('SIGTERM',()=>shutdown('SIGTERM'));
process.once('SIGINT',()=>shutdown('SIGINT'));
