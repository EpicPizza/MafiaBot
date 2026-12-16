import { Command } from "commander";
import { ChannelType, ChatInputCommandInteraction, OverwriteType, SlashCommandSubcommandBuilder } from "discord.js";
import { z } from "zod";
import { Event, type TextCommand } from '../../discord';
import { removeReactions } from "../../discord/helpers";
import { firebaseAdmin } from "../../utils/firebase";
import { findGameForChannel } from "../../utils/mafia/context";
import { getActiveGameDocs } from "../../utils/mafia/gameCache";
import { gameRef } from "../../utils/mafia/games";
import { onjoin, type RoleQueue } from "../../utils/mafia/invite";
import { editOverwrites } from "../../utils/mafia/main";
import { getUserByChannel, getUserByName } from "../../utils/mafia/user";
import { Subcommand } from "../../utils/subcommands";
import { fromZod } from '../../utils/text';

export const CoachCommand = {
    name: "coach",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('coach')
        .setDescription('Adds a coach to this DM channel and removes their spectator roles.')
        .addStringOption(option =>
            option
                .setName('player')
                .setDescription('Nickname of the coach.')
                .setRequired(true)
                .setAutocomplete(true)
        ),
    text: () => {
        return new Command()
            .name('coach')
            .description('Adds a coach to this DM channel and removes their spectator roles. Must be run inside a DM channel.')
            .argument('<nickname>', 'nickname of coach', fromZod(z.string().min(1).max(100)));
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const setup = interaction.instance.setup;
        const channel = interaction.type == 'text' ? interaction.message.channel : interaction.channel;

        if(channel == null || channel.type != ChannelType.GuildText || channel.guildId != setup.secondary.guild.id) {
            throw new Error("This command must be run inside a DM channel.");
        }

        const activeGames = await getActiveGameDocs(interaction.instance.id);
        const dmCategories = new Set([
            setup.secondary.dms.id,
            ...activeGames.map(doc => doc.data().channels?.dms as string | undefined).filter((id): id is string => id != undefined),
        ]);

        if(channel.parentId == null || !dmCategories.has(channel.parentId)) {
            throw new Error("This command must be run inside a DM channel.");
        }

        const nickname = interaction.type == 'text' ? interaction.program.processedArgs[0] as string : interaction.options.getString('player');
        if(nickname == null) throw new Error("Coach nickname must be specified.");

        const user = await getUserByName(nickname, interaction.instance, true);
        if(!user || (user.state != 1 && user.state != 6)) throw new Error("Player not found.");

        const [deadMember, mafiaMember, queued, coachedPlayer] = await Promise.all([
            setup.secondary.guild.members.fetch(user.id).catch(() => undefined),
            setup.tertiary.guild.members.fetch(user.id).catch(() => undefined),
            firebaseAdmin.getFirestore()
                .collection('instances').doc(interaction.instance.id)
                .collection('roles').where('id', '==', user.id).get(),
            getUserByChannel(channel.id, interaction.instance),
        ]);

        // Resolve the game that owns this DM channel (works both before and after game start).
        const gameId = activeGames.find(doc => doc.data().channels?.dms == channel.parentId)?.id
            ?? (await findGameForChannel(interaction.instance, channel.id))?.game.id
            ?? (activeGames.length == 1 && !activeGames[0].data().channels?.dms ? activeGames[0].id : undefined);

        if(gameId != undefined) {
            await gameRef(interaction.instance, gameId).collection('coaches').doc(user.id).set({
                channel: channel.id,
                player: coachedPlayer?.id ?? null,
            });
        }

        // Clear any pending spectator invites so joining later won't re-add spectator.
        await Promise.all(queued.docs.map(async doc => {
            const data = doc.data() as RoleQueue;
            if(!data.roles?.add?.includes("spectator")) return;

            const remaining = data.roles.add.filter(role => role != "spectator");
            const hasOtherWork = remaining.length > 0 || (data.roles.remove?.length ?? 0) > 0 || data.permissions != undefined || data.message != undefined;

            if(hasOtherWork) {
                await doc.ref.update({ "roles.add": remaining });
            } else {
                await doc.ref.delete();
            }
        }));

        if(mafiaMember?.roles.cache.has(setup.tertiary.spec.id)) {
            await mafiaMember.roles.remove(setup.tertiary.spec);
        }

        if(deadMember) {
            if(deadMember.roles.cache.has(setup.secondary.spec.id)) {
                await deadMember.roles.remove(setup.secondary.spec);
            }

            await channel.permissionOverwrites.edit(deadMember.id, editOverwrites(), { type: OverwriteType.Member });

            if(interaction.type != 'text') {
                await interaction.editReply({ content: `Added ${user.nickname} as coach in <#${channel.id}>.` });
            } else {
                await removeReactions(interaction.message);
                await interaction.message.react("✅");
            }
        } else {
            await onjoin({
                id: user.id,
                server: "secondary",
                roles: {},
                permissions: {
                    channel: channel.id,
                },
                game: gameId ?? null,
            }, interaction.instance);

            const invite = await setup.secondary.guild.invites.create(channel, { unique: true });
            const message = `${user.nickname} is not in the dead chat server. Here is an invite (they'll get access to <#${channel.id}> when they join):\nhttps://discord.com/invite/${invite.code}`;

            if(interaction.type != 'text') {
                await interaction.editReply({ content: message });
            } else {
                await removeReactions(interaction.message);
                await interaction.reply({ content: message });
            }
        }
    }
} satisfies Subcommand;
