import { Command } from "commander";
import { EmbedBuilder } from "@discordjs/builders";
import { Colors } from "discord.js";
import { Event, TextCommand } from "../discord";
import { Extension } from "../utils/extensions";
import { firebaseAdmin } from "../utils/firebase";
import { channelOf, findRunningGame } from "../utils/mafia/context";
import { gameRef } from "../utils/mafia/games";
import { StatsAction, TrackedMessage } from "../utils/mafia/tracking";

//Note: Errors are handled by bot, you can throw anywhere and the bot will put it in an ephemeral reply or message where applicable.

module.exports = {
    name: "Spectator Stats",
    emoji: "📊",
    commandName: "spectator",
    aliases: ["spec"],
    description: "Tracks spectator stats throughout the game.",
    priority: [], //events that need a return can only have one extensions modifying it, this prevents multiple extensions from modifying the same event
    help: "?spectator",
    commands: [
        () => {
            return new Command()
                .name('stats')
                .description('Show stats of spectator chat.');
        }
    ],
    interactions: [],
    onStart: async () => {},
    onLock: async () => {},
    onUnlock: async () => {},
    onCommand: async (command: Event<TextCommand>) => {
        command.inInstance();

        if(command.name != "stats" || command.message.guildId != command.instance.setup.secondary.guild.id) return;
        const ctx = await findRunningGame(command.instance, channelOf(command));
        if(ctx == undefined) return;

        // Secondary guild also hosts alive players' DM channels, so only allow this in the game's spectator chat (or its threads).
        const baseChannelId = command.message.channel.isThread() ? command.message.channel.parentId : command.message.channelId;
        if(baseChannelId != ctx.gameSetup.spec.id) return;

        const instance = command.instance;
        const db = firebaseAdmin.getFirestore();

        const doc = gameRef(instance, ctx.game.id).collection('spectator-stats').doc('tracking');
        const data = (await doc.get()).data();

        // First run for a game starts at the game's start, not the channel's whole history.
        const timestamp = data?.timestamp as number | undefined ?? ctx.game.start ?? 0;
        const statsActions = data?.stats as StatsAction[] ?? [];

        const gameSetup = ctx.gameSetup;

        const messages = (await db.collection('channels').doc(gameSetup.spec.id).collection('messages').orderBy('createdTimestamp').startAfter(timestamp).get()).docs.map(doc => doc.data() as TrackedMessage);
        const appendStats = messages.map(message => {
            return {
                messages: 1,
                words: (message.content ?? "").split(" ").length,
                id: message.authorId,
                day: 0,
                instance: instance.id,
                type: 'add',
                game: ctx.game.id,
                images: 0
            } satisfies StatsAction;
        });

        const reconciledStats = reconcileStats([...statsActions, ...appendStats]);

        reconciledStats.sort((a, b) => b.messages - a.messages);

        const lines = reconciledStats.map(current =>
            "<@" + current.id + "> » " + current.messages + " message" + (current.messages == 1 ? "" : "s") + " containing " + current.words + " word" + (current.words == 1 ? "" : "s")
        );

        const embed = new EmbedBuilder()
            .setTitle("Spectator Stats")
            .setColor(Colors.Blue)
            .setDescription(formatEmbedLines(lines));

        await command.reply({ embeds: [embed] });

        if(messages.length == 0) return; // nothing new to save

        await doc.set({
            timestamp: messages[messages.length - 1].createdTimestamp,
            stats: reconciledStats,
        }, { merge: true });

        return;
    },
    onInteraction: async () => {},
    onMessage: async () => {},
    onEnd: async () => {},
    onVote: async () => {},
    onVotes: async () => "",
    onHammer: async () => {},
    onRemove: async () => {},
    onDump: async () => {},
} satisfies Extension;

function formatEmbedLines(lines: string[]) {
    if(lines.length == 0) return "No Stats";

    const maxLength = 4096;
    const shown: string[] = [];
    let length = 0;

    for(let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const separator = shown.length > 0 ? 1 : 0;
        const reserve = i < lines.length - 1 ? `\n... and ${lines.length - i - 1} more`.length : 0;

        if(length + separator + line.length + reserve > maxLength) {
            shown.push(`... and ${lines.length - i} more`);
            break;
        }

        shown.push(line);
        length += separator + line.length;
    }

    return shown.join("\n");
}

function reconcileStats(statsEntries: StatsAction[]) {
    const compressed = [] as StatsAction[];

    for(let i = 0; i < statsEntries.length; i++) {
        const entry = statsEntries[i];
        const existing = compressed.find(e => e.day == entry.day && e.game == entry.game && e.id == entry.id);

        if(existing) {
            existing.messages += entry.messages;
            existing.words += entry.words;
            existing.images += entry.images;
        } else {
            compressed.push({ ...entry });
        }
    }

    return compressed;
}
