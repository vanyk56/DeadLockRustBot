import 'dotenv/config';
import {REST, Routes} from 'discord.js';
import {slashCommands} from './commands.js';

if(!process.env.DISCORD_TOKEN||!process.env.DISCORD_CLIENT_ID)throw new Error('Заполните DISCORD_TOKEN и DISCORD_CLIENT_ID');
const rest=new REST({version:'10'}).setToken(process.env.DISCORD_TOKEN);
const route=process.env.DISCORD_GUILD_ID?Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID,process.env.DISCORD_GUILD_ID):Routes.applicationCommands(process.env.DISCORD_CLIENT_ID);
await rest.put(route,{body:slashCommands}); console.log(`Зарегистрировано команд: ${slashCommands.length}`);
