import { Command } from "commander";
import {
    ApplicationCommandType,
    AttachmentBuilder,
    ChatInputCommandInteraction,
    ContextMenuCommandBuilder,
    ContextMenuCommandInteraction,
    Message,
    SlashCommandBuilder,
} from "discord.js";
import { Data, Event, TextCommand } from "../discord";
import { optionalText, uploadLimit } from "../utils/assets";
import { checkMod } from "../utils/mod";
import { generateSubwayVideo, GenerateSubwayVideoResult, uploadVideoFallback } from "../utils/subway";
import { VOICES } from "../utils/subway/tts";
import { simpleJoin } from "../utils/text";

type SubwayInteraction = ContextMenuCommandInteraction | ChatInputCommandInteraction | TextCommand;

const MESSAGE_LINK_RE = /^https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/(?:\d+|@me)\/(\d+)\/(\d+)\/?$/i;
const SNOWFLAKE_RE = /^\d{17,20}$/;

function extractMessageText(message: Message): string {
    const clean = message.cleanContent?.trim() ?? "";
    if (clean.length > 0) return clean;

    const embedParts: string[] = [];
    for (const embed of message.embeds) {
        if (embed.title?.trim()) embedParts.push(embed.title.trim());
        if (embed.description?.trim()) {
            embedParts.push(embed.description.trim());
        } else if (embed.fields?.length) {
            for (const field of embed.fields) {
                const name = field.name?.trim();
                const value = field.value?.trim();
                if (name && value) embedParts.push(`${name}: ${value}`);
                else if (value) embedParts.push(value);
            }
        }
    }

    if (embedParts.length > 0) return embedParts.join("\n");

    // Support forwarded Discord messages when content and embeds are empty.
    const snapshots = (message as Message & { messageSnapshots?: Map<string, { content?: string; embeds?: Message["embeds"] }> }).messageSnapshots;
    if (snapshots && snapshots.size > 0) {
        const snapshotParts: string[] = [];
        for (const snap of snapshots.values()) {
            if (snap.content?.trim()) snapshotParts.push(snap.content.trim());
            if (snap.embeds?.length) {
                for (const embed of snap.embeds) {
                    if (embed.title?.trim()) snapshotParts.push(embed.title.trim());
                    if (embed.description?.trim()) snapshotParts.push(embed.description.trim());
                }
            }
        }
        if (snapshotParts.length > 0) return snapshotParts.join("\n");
    }

    return "";
}

function getUploadLimit(interaction: Event<SubwayInteraction>): number {
    if (interaction.type === "text") {
        return uploadLimit(interaction);
    }
    if (interaction.isChatInputCommand()) {
        return uploadLimit(interaction);
    }
    // ContextMenuCommandInteraction shares BaseInteraction#attachmentSizeLimit with ChatInputCommandInteraction.
    return uploadLimit(interaction as unknown as ChatInputCommandInteraction);
}

function formatMiB(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function resolveMessageOption(interaction: ChatInputCommandInteraction, raw: string): Promise<Message> {
    const channel = interaction.channel;
    if (!channel || !("messages" in channel)) {
        throw new Error("Unable to fetch messages in this channel.");
    }

    const trimmed = raw.trim();
    let messageId: string;

    const linkMatch = trimmed.match(MESSAGE_LINK_RE);
    if (linkMatch) {
        const [, channelId, id] = linkMatch;
        if (channelId !== interaction.channelId) {
            throw new Error("Message link must point to a message in this channel.");
        }
        messageId = id;
    } else if (SNOWFLAKE_RE.test(trimmed)) {
        messageId = trimmed;
    } else {
        throw new Error("Invalid message ID or link. Provide a message ID or Discord message link from this channel.");
    }

    try {
        return await channel.messages.fetch(messageId);
    } catch {
        throw new Error("Couldn't find that message in this channel.");
    }
}

module.exports = {
    data: [
        {
            type: "context",
            name: "context-Subway Surfers",
            command: new ContextMenuCommandBuilder()
                .setName("Subway Surfers")
                .setType(ApplicationCommandType.Message),
        },
        {
            type: "text",
            name: "text-subway",
            command: () => {
                return new Command()
                    .name("subway")
                    .description("Narrate a message over Subway Surfers gameplay with animated captions. Reply to a message with ?subway or pass text directly.")
                    .option("-v, --voice <voice>", "narration voice")
                    .option("-b, --bg <background>", "background clip name")
                    .option("-m, --music <track>", "background music track name (or \"none\" to disable)")
                    .argument("[text...]", "text to narrate (optional when replying to a message)", simpleJoin);
            },
        },
        {
            type: "slash",
            name: "slash-subway",
            command: new SlashCommandBuilder()
                .setName("subway")
                .setDescription("Generate a Subway Surfers narration video with animated captions.")
                .addStringOption(option =>
                    option.setName("text")
                        .setDescription("Text to narrate.")
                        .setRequired(false)
                )
                .addStringOption(option =>
                    option.setName("message")
                        .setDescription("Message ID or Discord message link in this channel to narrate.")
                        .setRequired(false)
                )
                .addStringOption(option =>
                    option.setName("voice")
                        .setDescription("Narration voice.")
                        .setRequired(false)
                        .addChoices(...VOICES.slice(0, 25).map(v => ({ name: v.label, value: v.id })))
                )
                .addStringOption(option =>
                    option.setName("background")
                        .setDescription("Optional background clip name.")
                        .setRequired(false)
                )
                .addStringOption(option =>
                    option.setName("music")
                        .setDescription("Optional background music track name (or \"none\" to disable).")
                        .setRequired(false)
                ),
        },
    ] satisfies Data[],

    execute: async function (interaction: Event<SubwayInteraction>) {
        interaction.inInstance();

        const guildId = interaction.type === "text"
            ? (interaction.message.guildId ?? "")
            : (interaction.guildId ?? "");

        await checkMod(interaction.instance.setup, interaction.instance.global, interaction.user.id, guildId);

        if (interaction.type !== "text" && !interaction.isChatInputCommand() && !interaction.isMessageContextMenuCommand()) {
            return;
        }

        let rawText = "";
        let voice: string | undefined;
        let background: string | undefined;
        let music: string | undefined;
        let sourceMessageId: string | undefined;

        if (interaction.type === "text") {
            voice = interaction.program.getOptionValue("voice") as string | undefined;
            background = interaction.program.getOptionValue("bg") as string | undefined;
            music = interaction.program.getOptionValue("music") as string | undefined;

            const directText = optionalText(interaction.program.processedArgs[0])?.trim();
            if (directText && directText.length > 0) {
                rawText = directText;
                sourceMessageId = interaction.message.id;
            } else if (interaction.message.reference?.messageId) {
                const target = await interaction.message.fetchReference().catch(() => undefined);
                if (!target) {
                    throw new Error("Couldn't fetch the replied-to message.");
                }
                rawText = extractMessageText(target);
                sourceMessageId = target.id;
            } else {
                throw new Error("Reply to a message with `?subway`, or pass text directly (e.g. `?subway your text here`).");
            }
        } else if (interaction.isMessageContextMenuCommand()) {
            rawText = extractMessageText(interaction.targetMessage);
            sourceMessageId = interaction.targetMessage.id;
        } else {
            voice = interaction.options.getString("voice") ?? undefined;
            background = interaction.options.getString("background") ?? undefined;
            music = interaction.options.getString("music") ?? undefined;

            const textOption = interaction.options.getString("text")?.trim();
            const messageOption = interaction.options.getString("message")?.trim();

            if (textOption && textOption.length > 0) {
                rawText = textOption;
            } else if (messageOption && messageOption.length > 0) {
                const target = await resolveMessageOption(interaction, messageOption);
                rawText = extractMessageText(target);
                sourceMessageId = target.id;
            } else {
                throw new Error("Provide `text` or a `message` ID/link, or right-click a message → Apps → Subway Surfers.");
            }
        }

        if (!rawText.trim()) {
            throw new Error("That message has no text to narrate.");
        }

        const bypassCooldown = true;

        const maxBytes = getUploadLimit(interaction);

        let statusMessage: Message | undefined;
        if (interaction.type === "text") {
            statusMessage = await interaction.message.reply({
                content: "⏳ Queued...",
                allowedMentions: { parse: [] },
            });
        } else {
            await interaction.deferReply();
        }

        let lastStatus = statusMessage ? "⏳ Queued..." : "";
        const updateStatus = async (stage: string) => {
            const content = `⏳ ${stage}`;
            if (content === lastStatus) return;
            lastStatus = content;

            if (interaction.type === "text") {
                await statusMessage?.edit({ content, allowedMentions: { parse: [] } }).catch(() => {});
            } else {
                await interaction.editReply({ content, allowedMentions: { parse: [] } }).catch(() => {});
            }
        };

        let result: GenerateSubwayVideoResult | undefined;

        try {
            result = await generateSubwayVideo({
                text: rawText,
                userId: interaction.user.id,
                instance: interaction.instance,
                voice,
                background,
                music,
                maxBytes,
                bypassCooldown,
                onProgress: updateStatus,
            });

            const filename = `subway-${sourceMessageId ?? Date.now()}.mp4`;
            const truncationNote = result.truncated
                ? "✂️ Message was truncated to fit the narration limit."
                : "";

            if (result.sizeBytes <= maxBytes) {
                const attachment = new AttachmentBuilder(result.videoPath, { name: filename });
                const payload = {
                    content: truncationNote,
                    files: [attachment],
                    allowedMentions: { parse: [] as const },
                };

                if (interaction.type === "text") {
                    if (statusMessage) {
                        await statusMessage.edit(payload).catch(async () => {
                            await interaction.message.reply(payload);
                        });
                    } else {
                        await interaction.message.reply(payload);
                    }
                } else {
                    await interaction.editReply(payload);
                }
            } else {
                await updateStatus("Video exceeded Discord's upload limit — uploading to storage...");
                const url = await uploadVideoFallback(result.videoPath, filename);
                const content = [
                    `Video was too large to attach directly (${formatMiB(result.sizeBytes)}): ${url}`,
                    truncationNote,
                ].filter(Boolean).join("\n");

                const payload = {
                    content,
                    allowedMentions: { parse: [] as const },
                };

                if (interaction.type === "text") {
                    if (statusMessage) {
                        await statusMessage.edit(payload).catch(async () => {
                            await interaction.message.reply(payload);
                        });
                    } else {
                        await interaction.message.reply(payload);
                    }
                } else {
                    await interaction.editReply(payload);
                }
            }
        } catch (err: any) {
            if (interaction.type === "text" && statusMessage) {
                const message = err?.message ? String(err.message) : "Failed to generate video.";
                const edited = await statusMessage
                    .edit({ content: `❌ ${message}`, allowedMentions: { parse: [] } })
                    .then(() => true)
                    .catch(() => false);
                if (edited) return;
            }
            throw err;
        } finally {
            await result?.cleanup();
        }
    },
};
