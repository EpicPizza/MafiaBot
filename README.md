# Mafia Bot

This bot is made using discord.js library and typescript. Unless someone else recommends another database, I will be using Firebase since it is free and I know how to use it.

## Production

~~Not sure where I will running the bot, Heroku is kinda expensive now.~~ Heroku easy to use and somehow cheaper than google cloud.

## Commands

| Command                   | Action                                                 |
| :------------------------ | :------------------------------------------------------|
| `npm install`             | Installs dependencies                                  |
| `npm run dev`             | Updates commands on dev and starts the local bot.      |
| `npm run build`           | Build the production bot to `./build/`                 |
| `npm run prod`            | Updates commands on prod and runs the production bot.  |

## .env

| Value                     | Description                                            |
| :------------------------ | :------------------------------------------------------|
| `DEV`                     | Either TRUE or FALSE, signifies if running on dev.     |
| `DEVTOKEN`                | Token for development bot.                             |
| `DEVCLIENT`               | Client id of development bot.                          |
| `DEVGUILD`                | Guild id of server development bot is in.              |
| `FIREBASE_ADMIN`          | Key for firebase admin.                                |

## Database

Once you've added firebase admin credentials, run the /setup database command then fill out all null values in settings > setup. Use /setup check to check which values are missing.

## Project Struture

- Commands: Slash, text, modal, button, context, select, reactions command files.
- Utils: Common functions used throughout Mafia Bot.
- Extensions: Additional game mechanics and bot functions meant to be easily disabled and not clutter main code.

Top Files

- archive.ts - idk why it's still here, prob fits better in utils
- disable.ts - to disable discord bot while just registering commands
- discord.ts - the main file, has command handlers and related event handlers
- firebase.ts - Firebase Admin setup
- register.ts - command registering file
- setup.ts - the file thats get called to register commands, first disabling bot and then calling the real register file

## Utils

- extension.ts - Reads extensions in /extensions
- games.ts - Handles game-by-game functions (creating, archiving, signups, etc).
- main.ts - Handles active game functions (locking, start, end, permissions, invites, days, etc)
- mod.ts - just functions for checking mod
- setup.ts - functions for fetching channels, servers, roles that always stay the same game to game
- timing.ts - grace/lock scheduling functions
- tracking.ts - functions for stats
- user.ts - functions for fetching users
- vote.ts - functions for fetching/setting votes

## Commands

I think you get the point by now, I'll just cover quirks now:

### Command Structure

Here is the exact type for a command:

`export type Data = ({
    type: 'button',
    name: string,
    command: ZodObject<any>,
} | {
    type: 'slash',
    name: string,
    command: SlashCommandBuilder | SlashCommandOptionsOnlyBuilder | SlashCommandSubcommandsOnlyBuilder | Function,
} | {
    type: 'context',
    name: string,
    command: ContextMenuCommandBuilder,
} | {
    type: 'modal',
    name: string,
    command: ZodObject<any>,
} | {
    type: 'select',
    name: string,
    command: ZodObject<any>,
} | {
    type: 'text',
    description?: string,
    name: string,
    command: TextCommandArguments,
} | {
    type: 'reaction',
    name: string,
    command: string,
});`

The command type always prefixes to the actual name, so its slash-vote, text-help, context-Delete, etc. I know it's kinda bad practice to do that, but whatever.

There can be multiple commands, and of different types, that get executed by the same function. This makes it super easy to add alias commands or commands that can easily be run in the same context, most commonly for text/slash commands.

This makes for cases like the vote command, which is actually a group of 5 individual commands.

### Text commands

For declaring arguments, there are required and optional arguments. Required always go before optional, and they always go in order. You can't have the second optional argument without having the first optional argument. These arguments are declared with zod and are parsed automatically, so you just need to check the type.

Example:

`text: {
    required: [ z.string().regex(/^<@\d+>$/) ]
} satisfies TextCommandArguments` 
from ./commands/mod/invite.ts

### Interactions with customId

The format of the customId is standardized throughout the bot. It is JSON containing the name and then any other needed arguments. Gets automatically parsed but the main button handler.

Example

`command: z.object({
    name: z.literal('reactivate'),
    game: z.string().min(1).max(100)
}),`
from ./commands/mod/signups.ts

### Subcommands

Generally straightforward for slash commands, uses the subcommand builder as usual and the main subcommand file in the subcommand directory handles finding the right execution.

./mod.ts - intializes top command and handles top execution
./mod/mod.ts - reads all the subcommands and then finds subcommand to execute
./mod/command.ts - subcommand declarations/functions

For text commands, it is essentially a complete copy of the top text command handler, the only quirk with this is that arguments[0] is the subcommand name, so it starts from arguments[1].

### Extension Commands

Honestly, I would probably rewrite subcommands to how extension commands work. There can only be text commands for extensions. They are handled alongside all other text commands (no seperate command handling). The bo looks for the extension prefix (commandName), and then runs the command as any other command, but with the additional name field to differientiate. Arguments start normally at index 0 unlike subcommands. 

Notes:

- By declaring commandName as an array with all the individual command names, you remove the extension command prefix. Look at ./extensions/gambling.ts
- Shorthands: useful for declaring one individual command without extension prefix, { name: the command name to be called by, to: which command to point to within the extension }. Look at ./extensions/whispers.ts

## Subway Surfers Narration Videos

Turn any Discord message (or custom text) into a vertical 9:16 Subway Surfers gameplay video with neural TTS narration and animated word-by-word captions. Restricted to mods.

### Usage

- **Message Context Menu:** Right-click any message → **Apps** → **Subway Surfers**
- **Reply / Text Command:** Reply to a message with `?subway` (or pass text directly: `?subway -v guy -b subway1 -m chill your text here`). Flags: `-v, --voice <voice>`, `-b, --bg <background>`, and `-m, --music <track>` (pass `none` to disable music).
- **Slash Command:** `/subway` with optional `text`, `message` (message ID or link in the current channel), `voice`, `background`, and `music`.

Videos larger than the server's Discord upload limit automatically fall back to a Firebase Storage link.

### VM Requirements

Install `ffmpeg` (includes `ffprobe`) and a bold sans-serif font (such as DejaVu Sans) on the host VM:

```bash
sudo apt-get update && sudo apt-get install -y ffmpeg fonts-dejavu-core
```

### Adding Background Clips

Background videos (`.mp4`, `.mov`, `.mkv`, `.webm`) are resolved in this order:

1. `SUBWAY_BACKGROUND_PATH` env var pointing to a single video file.
2. `SUBWAY_BACKGROUNDS_DIR` env var (or default `./assets/subway/`) containing one or more video clips.
3. MafiaBot's asset system (`?asset add`) — upload a video asset named `subway` (or any name passed via `-b`/`background`), or add video assets to an asset group named `subway`.

### Adding Background Music (Optional)

If music tracks (`.mp3`, `.wav`, `.m4a`, `.ogg`, `.flac`, `.aac`, `.opus`) are configured, one is mixed quietly under the narration and faded out at the end. Tracks are resolved in this order:

1. `SUBWAY_MUSIC_PATH` env var pointing to a single audio file.
2. `SUBWAY_MUSIC_DIR` env var (or default `./assets/subway/music/`) containing one or more audio tracks.
3. MafiaBot's asset system (`?asset add`) — upload an audio asset named `subway-music` (or any name passed via `-m`/`music`), or add audio assets to an asset group named `subway-music`.

Optional env vars: `SUBWAY_COOLDOWN_MS` (per-user cooldown in ms, default `30000`), `SUBWAY_MUSIC_VOLUME` (music mix level `0.01`–`1.0`, default `0.15`).