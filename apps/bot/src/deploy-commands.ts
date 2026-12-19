/**
 * Deploy slash commands to Discord API
 * Run: npm run deploy-commands
 */

import { REST, Routes } from 'discord.js';
import { config } from './config';
import { ALL_COMMANDS } from './commands/registry';

export async function deployCommands(): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(config.discordToken);
  const commands = ALL_COMMANDS.map((cmd) => cmd.data.toJSON());

  console.log(`🔄 Deploying ${commands.length} slash commands...`);

  if (config.discordDevGuildId) {
    await rest.put(
      Routes.applicationGuildCommands(config.discordClientId, config.discordDevGuildId),
      { body: commands },
    );
    console.log(`✅ Deployed ${commands.length} commands to guild ${config.discordDevGuildId}`);
  } else {
    await rest.put(
      Routes.applicationCommands(config.discordClientId),
      { body: commands },
    );
    console.log(`✅ Deployed ${commands.length} commands globally`);
  }
}

if (require.main === module) {
  deployCommands().catch((error) => {
    console.error('❌ Failed to deploy commands:', error);
    process.exitCode = 1;
  });
}
