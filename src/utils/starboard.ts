import { ColorResolvable, Colors, EmbedBuilder } from "discord.js";
import { firebaseAdmin } from "./firebase";
import { Instance } from "./instance";
import { completeMessage } from "./archive";
import { getMainChatIds } from "./mafia/context";
import { fetchMessage, MessageAction, ReactionAction } from "./mafia/tracking";

interface StarboardSettings {
    channel: string,
    threshold: number,
}

export async function updateStarboard(instance: Instance, messageBatch: MessageAction[], reactionBatch: ReactionAction[]) {
    if(messageBatch.length == 0 && reactionBatch.length == 0) return;

    let ids = [] as { id: string, channel: string }[];
    let toDelete = [] as { id: string, channel: string }[];

    messageBatch.forEach(entry => {
        if(entry.type == "edit" || entry.type == "create") {
            ids.push({ channel: entry.message.channelId, id: entry.message.id });
        } else {
            toDelete.push({ channel: entry.deleted.channel, id: entry.deleted.id });
        }
    });

    reactionBatch.forEach(entry => {
        ids.push({ channel: entry.channel, id: entry.id });
    });

    // The server's main chat and every game's main chat.
    const mainChats = await getMainChatIds(instance);

    toDelete = toDelete.filter((entry, index, self) =>
        mainChats.has(entry.channel) &&
        self.findIndex(t => t.id === entry.id) === index
    );

    ids = ids.filter((entry, index, self) =>
        mainChats.has(entry.channel) &&
        !toDelete.find(deleting => deleting.id == entry.id) &&
        self.findIndex(t => t.id === entry.id) === index
    );

    if(ids.length == 0 && toDelete.length == 0) return;

    const db = firebaseAdmin.getFirestore();
    const settingsDoc = await db.collection('instances').doc(instance.id).collection('starboard').doc('settings').get();
    if(!settingsDoc.exists) return;

    const settings = settingsDoc.data() as StarboardSettings | undefined;
    if(settings == undefined) return;

    const channel = await instance.setup.primary.guild.channels.fetch(settings.channel, { cache: true });
    if(channel == null || !('messages' in channel)) throw new Error("(" + instance.id + ") starboard channel not found");

    const messages = (await Promise.all(ids.map(async entry => fetchMessage({ channelId: entry.channel, id: entry.id, partial: true })))).filter(entry => entry != undefined && 'authorId' in entry);
    const deleting = (await Promise.all(toDelete.map(async entry => fetchMessage({ channelId: entry.channel, id: entry.id, partial: true })))).filter(entry => entry != undefined && 'authorId' in entry);

    await Promise.allSettled(deleting.map(async trackedMessage => {
        const exists = trackedMessage.starboard == undefined ? undefined : (await channel.messages.fetch({ message: trackedMessage.starboard, cache: true })).id;

        if(exists) {
            await channel.messages.delete(exists);
        }
    }));

    await Promise.allSettled(messages.map(async trackedMessage => {
        const message = await completeMessage(trackedMessage, "reduced", true);

        if(message.stars < settings.threshold) return;

        const { content, embed } = buildStarboardMessage(message);

        const exists = trackedMessage.starboard == undefined ? undefined : (await channel.messages.fetch({ message: trackedMessage.starboard, cache: true })).id;

        if(exists) {
            await channel.messages.edit(exists, {
                embeds: [embed],
                content: content,
            });
        } else {
            const newMessage = await channel.send({
                embeds: [embed],
                content: content,
            });

            await db.collection('channels').doc(trackedMessage.channelId).collection('messages').doc(trackedMessage.id).update({
                starboard: newMessage.id,
            });
        }
    }));
}

export function buildStarboardMessage(message: Awaited<ReturnType<typeof completeMessage>>) {
    const tier = getTier(message.stars);

    const content = tier.emoji + " **" + message.stars + "** https://discord.com/channels/" + message.guildId + "/" + message.channelId + "/" + message.id;

    const embed = new EmbedBuilder()
        .setAuthor({ name: message.nickname ?? message.username, iconURL: message.avatarURL })
        .setFooter({ text: new Date(message.createdTimestamp).toLocaleString() })
        .setColor(tier.color);

    if(message.content.length > 0 || (message.reactions?.length ?? 0) > 0) embed.setDescription(message.content + "\n\n" + message.reactions);

    const image = message.attachments.find(attachment => 'contentType' in attachment && typeof attachment.contentType == 'string' && attachment.contentType.startsWith("image"));
    if(image) embed.setImage(image.url);

    return { content, embed };
}

export function getTier(stars: number): { emoji: string, color: ColorResolvable } {
    if(stars > 25) {
        return { emoji: '🎆', color: Colors.Purple };
    } else if(stars > 21) {
        return { emoji: '🌠', color: Colors.Blue };
    } else if(stars > 18) {
        return { emoji: '✨', color: Colors.Red };
    } else if(stars > 14) {
        return { emoji: '💫', color: Colors.Orange };
    } else if(stars > 10) {
        return { emoji: '🌟', color: Colors.Yellow };
    } else {
        return { emoji: '⭐', color: Colors.White };
    }
}
