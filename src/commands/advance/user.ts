import { Command } from "commander";
import { ChatInputCommandInteraction, SlashCommandSubcommandBuilder } from "discord.js";
import { fromZod } from "../../utils/text";
import { z } from "zod";
import { Event, TextCommand } from "../../discord";
import { firebaseAdmin } from "../../utils/firebase";
import { AccountState, createUser, editUser, getUser, getUserByName, setUserState, User } from "../../utils/mafia/user";
import { Subcommand } from "../../utils/subcommands";
import { removeReactions } from "../../discord/helpers";
import client from "../../discord/client";

const requirements = z.string().max(20, "Max length 20 characters.").min(1, "Min length two characters.").regex(/^[a-zA-Z\/]+$/, "Only letters allowed. No spaces.");

export const ReserveCommmand = {
    name: "reserve",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('reserve')
        .setDescription('Reserve a nickname.')
        .addStringOption(option => 
            option 
                .setName('nickname')
                .setDescription('Nickname to reserve...')
                .setRequired(true)
        ),
    text: () => {
        return new Command()
            .name('reserve')
            .description('Reserve a nickname.')
            .argument('<nickname>', 'nickname to reserve', fromZod(requirements));
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const nickname = interaction.type == 'text' ? interaction.program.processedArgs[0] : requirements.parse(interaction.options.getString('nickname'));

        const fetch = await getUserByName(nickname, interaction.instance);

        console.log(nickname);

        if(fetch != undefined) {
            if(fetch.state == 1 || fetch.state == 6 || fetch.state == 2) {
                throw new Error("Unknown user / Duplicate names not allowed.");
            } else if(fetch.state == 3) {
                throw new Error("Already reserved?");
            }
        }

        const db = firebaseAdmin.getFirestore();

        const id = "reserved-" + crypto.randomUUID();

        const ref = db.collection('instances').doc(interaction.instance.id).collection('users').doc(id);

        await ref.set({
            nickname: nickname,
            lName: nickname.toLowerCase(),
            id: id,
            channel: null,
            pronouns: null,
            state: 3,
        } satisfies User);

        if(interaction.type != 'text') {
            await interaction.editReply({ content: "Reserved nickname."});
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;

export const ImportCommand = {
    name: "import",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('import')
        .setDescription('Import a user.')
        .addUserOption(option =>
            option  
                .setName('member')
                .setDescription('Member to set nickname.')
                .setRequired(true)
        )
        .addStringOption(option => 
            option 
                .setName('nickname')
                .setDescription('Nickname to reserve...')
                .setRequired(true)
        ),
    text: () => {
        return new Command()
            .name('import')
            .description('Reserve a nickname.')
            .argument('<@member>', 'id to invite', fromZod(z.string()))
            .argument('<nickname>', 'nickname to reserve', fromZod(requirements));
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const nickname = interaction.type == 'text' ? interaction.program.processedArgs[1] : requirements.parse(interaction.options.getString('nickname'));

        const id: string = interaction.type == 'text' ? interaction.program.processedArgs[0] : interaction.options.getUser('member')?.id
        const user = await getUser(id, interaction.instance);

        const fetch = await getUserByName(nickname, interaction.instance);

        let aliasTaken = false;

        if(user != undefined && fetch != undefined && fetch.id != user.id) {
            if(fetch.state == 1 || fetch.state == 6 || fetch.state == 2) {
                throw new Error("Unknown user / Duplicate names not allowed.");
            } else if(fetch.state == 3) {
                throw new Error("Reserved nickname.");
            } else if(fetch.state == 4) {
                firebaseAdmin.getFirestore().collection('instances').doc(interaction.instance.id).collection('users').doc(fetch.id).delete();

                const dm = await client.users.cache.get(fetch.for)?.createDM();
                
                if(dm) dm.send("Your alias (" + fetch.nickname + ") has been taken as a nickname.");

                aliasTaken = true;
            }
        }

        const db = firebaseAdmin.getFirestore();

        const ref = db.collection('instances').doc(interaction.instance.id).collection('users').doc(id);

        await ref.set({
            nickname: nickname,
            lName: nickname.toLowerCase(),
            id: id,
            channel: null,
            pronouns: null,
            state: 2,
        } satisfies User);

        if(interaction.type != 'text') {
            await interaction.editReply({ content: "User imported. " + (aliasTaken ? "(taken from alias)" : "")});
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;

export const SetAlias = {
    name: "alias",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('alias')
        .setDescription('Import a user.')
        .addUserOption(option =>
            option  
                .setName('member')
                .setDescription('Member to set nickname.')
                .setRequired(true)
        )
        .addStringOption(option => 
            option 
                .setName('nickname')
                .setDescription('Nickname to reserve...')
                .setRequired(true)
        )
        .addBooleanOption(option =>
            option
                .setName("remove")
                .setDescription("Whether to remove this role.")
        ),
    text: () => {
        return new Command()
            .name('alias')
            .description('Reserve a nickname.')
            .argument('<@member>', '@ to invite', fromZod(z.string().regex(/^<@\d+>$/, "Not a valid @!")))
            .argument('<nickname>', 'nickname to reserve', fromZod(requirements))
            .option('--remove', 'whether to remove this role instead');
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const nickname = interaction.type == 'text' ? interaction.program.processedArgs[1] : requirements.parse(interaction.options.getString('nickname'));
        const remove = interaction.type == 'text' ? interaction.program.getOptionValue("remove") === true : interaction.options.getBoolean('remove') ?? false;

        const id: string = interaction.type == 'text' ? interaction.program.processedArgs[0].substring(2, interaction.program.processedArgs[0].length - 1) : interaction.options.getUser('member')?.id
        const user = await getUser(id, interaction.instance);

        const fetch = await getUserByName(nickname, interaction.instance);

        const db = firebaseAdmin.getFirestore();

        if(remove) {
            if(!fetch) throw new Error("No alias to remove?");

            db.collection('instances').doc(interaction.instance.id).collection('users').doc(fetch.id).delete();

            if(interaction.type != 'text') {
                await interaction.editReply({ content: "Alias removed."});
            } else {
                await removeReactions(interaction.message);

                await interaction.message.react("✅");
            }

            return;
        }

        if(user != undefined && fetch != undefined && fetch.id != user.id) {
            if(fetch.state == 1 || fetch.state == 6 || fetch.state == 2) {
                throw new Error("Unknown user / Duplicate names not allowed.");
            } else if(fetch.state == 3) {
                throw new Error("Reserved nickname.");
            } else if(fetch.state == 4) {
                throw new Error("Alias taken.");
            }
        }

        const aliasId = "reserved-" + crypto.randomUUID();

        const ref = db.collection('instances').doc(interaction.instance.id).collection('users').doc(aliasId);

        await ref.set({
            nickname: nickname,
            lName: nickname.toLowerCase(),
            id: aliasId,
            channel: null,
            pronouns: null,
            state: 4,
            for: id,
        } satisfies User);

        if(interaction.type != 'text') {
            await interaction.editReply({ content: "Alias set."});
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;

const accountStateMap: Record<string, AccountState> = {
    '1': 1,
    'active': 1,
    '2': 2,
    'imported': 2,
    '6': 6,
    'locked': 6,
};

const accountStateLabels: Record<AccountState, string> = {
    1: 'active',
    2: 'imported',
    6: 'locked',
};

export const StateCommand = {
    name: "state",
    subcommand: true,

    slash: new SlashCommandSubcommandBuilder()
        .setName('state')
        .setDescription("Set the state of a player's account.")
        .addStringOption(option =>
            option
                .setName('player')
                .setDescription('Nickname, @mention, or ID of the account.')
                .setRequired(true)
                .setAutocomplete(true)
        )
        .addStringOption(option =>
            option
                .setName('state')
                .setDescription('State to set the account to.')
                .setRequired(true)
                .addChoices(
                    { name: 'active (1)', value: '1' },
                    { name: 'imported (2)', value: '2' },
                    { name: 'locked (6)', value: '6' },
                )
        ),
    text: () => {
        return new Command()
            .name('state')
            .description("Set the state of a player's account.")
            .argument('<player>', 'nickname, @mention, or ID of the account', fromZod(z.string().min(1).max(100)))
            .argument('<state>', 'state to set (active/1, imported/2, locked/6)', fromZod(z.string().min(1).max(20)));
    },

    execute: async (interaction: Event<TextCommand | ChatInputCommandInteraction>) => {
        interaction.inInstance();

        if(!interaction.instance.global.admin.includes(interaction.user.id)) throw new Error("You don't have permission to do this!");

        if(interaction.type != 'text') {
            await interaction.deferReply({ ephemeral: true });
        } else {
            await interaction.message.react("<a:loading:1256150236112621578>");
        }

        const playerInput = interaction.type == 'text' ? interaction.program.processedArgs[0] as string : interaction.options.getString('player', true);
        const stateInput = interaction.type == 'text' ? interaction.program.processedArgs[1] as string : interaction.options.getString('state', true);

        const state = accountStateMap[stateInput.trim().toLowerCase()];
        if(state == undefined) throw new Error("Invalid state. Use active (1), imported (2), or locked (6).");

        const mentionMatch = playerInput.match(/^<@!?(\d+)>$/);
        let user: User | undefined;

        if(mentionMatch) {
            user = await getUser(mentionMatch[1], interaction.instance);
        } else {
            user = await getUserByName(playerInput, interaction.instance, true);
            if(!user) {
                user = await getUser(playerInput, interaction.instance);
            }
        }

        if(!user) throw new Error("Player not found.");
        if(user.state == 3 || user.state == 4) throw new Error("Cannot change state of a reserved nickname or alias.");

        await setUserState(user.id, state, interaction.instance);

        if(interaction.type != 'text') {
            await interaction.editReply({ content: `Set **${user.nickname}**'s state to **${accountStateLabels[state]}** (${state}).` });
        } else {
            await removeReactions(interaction.message);

            await interaction.message.react("✅");
        }
    }
} satisfies Subcommand;