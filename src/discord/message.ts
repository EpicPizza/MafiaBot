import { ChannelType, ClientEvents, Colors, EmbedBuilder, Events, Guild, Message, MessageReplyOptions, TextChannel, WebhookClient } from "discord.js";
import stringArgv from "string-argv";
import client from "./client";
import { getAllExtensions, getExtensions } from "../utils/extensions";
import { addReaction, createMessage, deleteMessage, removeAllReactions, removeReactionEmoji, removeReaction, updateMessage, fetchMessage, transformMessage, updateSnipeMessage } from "../utils/mafia/tracking";
import type { TextCommand, ReactionCommand, Event } from ".";
import { removeReactions } from "./helpers";
import { firebaseAdmin } from "../utils/firebase";
import { DocumentReference, FieldValue } from "firebase-admin/firestore";
import { getSetup } from "../utils/setup";
import { archiveMessage, Reaction } from "../utils/archive";
import { Command } from "commander";
import { getHelpEmbed } from "./help";
import { getAuthority, Instance } from "../utils/instance";
import { getWebhook } from "../utils/webhook";
import { SafeError } from "../utils/error";
import { findGameForChannel, isMainChat } from "../utils/mafia/context";
import { checkSlowmodeBypass } from "../utils/mafia/slowmode";

export async function messageCreateHandler(...[message, throws]: [...ClientEvents[Events.MessageCreate], throws?: boolean]) {
    try {
        const ignore = (process.env.IGNORE ?? "---").split(",");
        if(ignore.includes(message.guildId ?? "---")) return;

        await bigbooms(message);

        if(!('spoofed' in message)) {
            await createMessage(message);
            void checkSlowmodeBypass(message).catch(e => console.log(e));
        }

        if (!message.content.startsWith("?") || message.content.length < 2 || message.content.replace(/\?/g, "").length == 0) return;

        if (message.author.bot) return;

        const name = message.content.substring(1, message.content.indexOf(" ") == -1 ? message.content.length : message.content.indexOf(" "));

        getAllExtensions().find(extension => {
            if (extension.commandName == name || extension.aliases?.includes(name)) return true;

            if (typeof extension.commandName == 'string' && extension.shorthands != undefined) {
                const subcommand = extension.shorthands.find(shorthand => shorthand.name == name);

                if (!subcommand) return false;

                message.content = message.content.replace(name, extension.commandName + " " + subcommand.to);

                return true;
            }
        }); //just using find to short circuit once shorthand found*/

        const commands = Array.from(client.commands.values()).filter(command => command.type == "text");
        let program: Command = new Command().name('mafiabot');

        commands.forEach(text => { 
            const command = text.command(); 
            command.exitOverride(); 
            program.addCommand(command); 
        });

        /*let command = client.commands.get(`text-${name}`);
        if (command == undefined || command.type != 'text') return;*/

        //const program = command.command();
        program.exitOverride();
        const values = stringArgv(message.content.replaceAll("—", "--").replaceAll("“", "\"").replaceAll("”", "\"").slice(1));

        try {
            await program.parseAsync(values, { from: 'user' });
        } catch (e: any) {
            if (e.code === 'commander.unknownCommand') return;

            if (e.code === 'commander.helpDisplayed' || e.code === 'commander.version' || e.code === 'commander.help') {
                // Help or version is displayed.

                let name: string = "unknown";

                const command = program.commands.find(c => c.name() === program.args[0] || c.aliases().includes(program.args[0]));

                if (program.args[0] == "help") {
                    name = "help";
                } else if (program.args.length > 1 && command) {
                    const subcommand = command.commands.find(c => c.name() === program.args[1] || c.aliases().includes(program.args[1]));
                    name = subcommand?.name() ? command.name() + "-" + subcommand?.name() : command.name();
                } else if(command) {
                    name = command.name();
                }

                const embed = await getHelpEmbed(name);

                await message.reply({ embeds: [embed] });

                return;
            }

            // For other commander errors, re-throw.
            throw e;
        }

        const parsedCommand = program.commands.find(c => c.name() === program.args[0] || c.aliases().includes(program.args[0]));
        if(parsedCommand == undefined) throw new Error("Command not found!");
        const command = client.commands.get(`text-${parsedCommand.name()}`);
        if(command == undefined) throw new Error("Command not found!");

        const instance = await getAuthority(message.guildId ?? "---", false);

        try {
            await command.execute({
                name: parsedCommand.name(),

                inInstance: () => { if(instance == undefined) throw new Error("Server not setup!"); },
                instance: instance,

                user: message.author,
                type: 'text',
                program: parsedCommand,
                message: message,
                reply: (options: MessageReplyOptions) => { return message.reply(options); }, //for consistency with interactions
            } satisfies Event<TextCommand>);
        } catch (e: any) {
            if(throws) throw e;

            console.log(e);

            await removeReactions(message);

            await message.reply({ content: e.message });
        }

        /*safeTry(async () => {
            
        }, async (e) => {
            try {
                console.log(e);

                const setup = await getSetup();

                await removeReactions(message);

                if(e.type == 'safe') {
                    await message.reply({ content: 'Error ' + e.exception.code + ": " +  e.exception.message });
                } else {
                    await setup.secondary.logs.send({ embeds: [
                        new EmbedBuilder()
                            .setTitle('Unexpected Error')
                            .setColor(Colors.Red)
                            .setDescription(`${message.content}\n\n` + e.exception.message)
                    ]});
                }
            } catch(e) {
                console.log(e);
            }
        });*/
    } catch (e: any) {
        if(throws) throw e;

        if (message.content.startsWith("?") && message.content.length > 1) {
            let errorMessage = e.message as string;
            if (errorMessage.includes("\n")) errorMessage = errorMessage.slice(0, errorMessage.indexOf("\n")) + " ... trimmed";

            message.reply(errorMessage);
        }

        console.log(e);
    }
}

export async function messageUpdateHandler(...[oldMessage, newMessage]: ClientEvents[Events.MessageUpdate]) {
    try {
        await updateMessage(oldMessage, newMessage);
    } catch (e) {
        console.log(e);
    }
}

export async function messageDeleteHandler(...[message]: ClientEvents[Events.MessageDelete]) {
    try {
        if(!message.guildId) return;
        
        const instance = await getAuthority(message.guildId);
        if(!(instance && instance.setup.primary.guild.id == message.guildId && await isMainChat(instance, message.channelId))) return; //don't need to track every message in the main server

        const purged = await deleteMessage(message) ?? false;
        const owner = await findGameForChannel(instance, message.channelId, true);
        if(purged || owner == undefined || owner.gameSetup.main.id != message.channelId) return;

        const tracked = await fetchMessage(message);
        if(!tracked || !('createdTimestamp' in tracked)) return;

        if(!('fetchWebhooks' in message.channel)) return;

        const webhook = await getWebhook(message.channel);

        const result = await archiveMessage({ message: tracked, webhook: webhook.client, reactions: 'full' });

        webhook.destroy();

        await updateSnipeMessage({ channelId: result.channel_id, id: result.id }, message.id);
    } catch (e) {
        console.log(e);
    }
}

export async function messageReactionRemoveHandler(...[reaction, user]: ClientEvents[Events.MessageReactionRemove]) {
    try {
        await removeReaction(reaction, user);
    } catch(e) {
        console.log(e);
    }
}

export async function messageReactionRemoveAllHandler(...[message]: ClientEvents[Events.MessageReactionRemoveAll]) {
    try {
        await removeAllReactions(message);
    } catch(e) {
        console.log(e);
    }
}

export async function messageReactionRemoveEmojiHandler(...[reaction]: ClientEvents[Events.MessageReactionRemoveEmoji]) {
    try {
        await removeReactionEmoji(reaction);
    } catch(e) {
        console.log(e);
    }
}

export async function messageReactionAddHandler(...[reaction, user]: ClientEvents[Events.MessageReactionAdd]) {
    try {
        await addReaction(reaction, user);

        if (reaction.partial) {
            reaction = await reaction.fetch();
        }

        if (user.bot == true) return;

        const command = client.commands.get('reaction-' + reaction.emoji.toString());

        if (command == undefined || command.type != 'reaction') {

            return;
        }

        const instance = await getAuthority(reaction.message.guildId ?? "---", false);

        reaction.message = await reaction.message.fetch(true);
        user = await user.fetch(true);

        try {
            await command.execute({
                name: command.name,

                inInstance: () => { if(instance == undefined) throw new Error("Server not setup!"); },
                instance: instance,

                type: 'reaction',
                message: reaction.message,
                reply: (options: MessageReplyOptions) => { return reaction.message.reply(options); }, //for consistency with interactions
                user: user,
                reaction: reaction,
            } satisfies Event<ReactionCommand>);
        } catch (e: any) {
            try {
                console.log(e);

                const dm = await client.users.cache.get(user.id)?.createDM();

                if (dm != undefined) {
                    await dm.send({ content: "Reaction Command Error: " + e.message as string })
                }
            } catch (e) {
                console.log(e);
            }
        }
    } catch (e) {
        console.log(e);
    }
}


async function messageExtensions(extensionNames: string[], message: Message) {
    const extensions = getExtensions(extensionNames);

    const promises = [] as Promise<any>[];

    extensions.forEach(extension => { promises.push(extension.onMessage(message)) });

    const results = await Promise.allSettled(promises);

    const fails = results.filter(result => result.status == "rejected");

    if (fails.length > 0) {
        console.log(fails);

        throw new Error(fails.reduce<string>((accum, current) => accum + (current as unknown as PromiseRejectedResult).reason + "\n", ""));
    }
}


export async function getRatelimit(type: string, id: string, instance: Instance) {
    const db = firebaseAdmin.getFirestore();
    const ref = db.collection('instances').doc(instance.id).collection('ratelimits').doc(type);
    return (await ref.get()).data()?.[id];
}

export async function setRatelimit(type: string, id: string, next: number, instance: Instance) {
    const db = firebaseAdmin.getFirestore();
    const ref = db.collection('instances').doc(instance.id).collection('ratelimits').doc(type);
    await ref.set({ [id]: next }, { merge: true });
}

let freeze = false;
let timeout = 1000 * 60 * 60;

async function bigbooms(message: Message) {
    /*wconst instance = await getAuthority(message.guildId ?? "---", false);
    if(instance == undefined) {
        return;
    }

    if(message.author.id == process.env.OWNER && message.content == "freeze") {
        freeze = !freeze;

        if(!freeze) {
            message.react("✅");
        } else {
            message.react("<:cross:1258228069156655259>");
        }
    }

    if(message.content.toLowerCase().includes("ts pmo") && message.author.bot == false && message.guildId != "569988266657316884") {
        await message.reply("ts pmo 🥀");
    }

    if(message.content.toLowerCase().includes("big boom") && message.author.bot == false && message.guildId != "569988266657316884") {
        const index = message.content.toLowerCase().indexOf("big boom");

        let numberString = "";

        for(let i = index - 2; i >= 0; i--) {
            if(!isNaN(parseInt(message.content.charAt(i)))) {
                numberString = message.content.charAt(i) + numberString;
            } else {
                break;
            }
        }

        let number = parseInt(numberString);
        if(isNaN(number)) number = 0;

        if(!(number <= 10 || message.author.id == process.env.OWNER || (message.author.id == "1027069893092315176" && message.channelId == "1361209407400185976"))) number = 10;

        for(let i = 0; i < number; i++) {
            await new Promise((resolve) => {
                setTimeout(() => {
                    resolve(true);
                }, 1000);
            })

            if(freeze && message.author.id != process.env.OWNER) {
                return;
            }

            //@ts-ignore
            await message.channel.send("BOOM 💥");
        }
    }

    if(message.content.toLowerCase().includes("big harold") && message.author.bot == false  && message.guildId != "569988266657316884") {
        const index = message.content.toLowerCase().indexOf("big harold");

        let numberString = "";

        for(let i = index - 2; i >= 0; i--) {
            if(!isNaN(parseInt(message.content.charAt(i)))) {
                numberString = message.content.charAt(i) + numberString;
            } else {
                break;
            }
        }

        let number = parseInt(numberString);
        if(isNaN(number)) number = 0;

        if(!(number <= 10 || message.author.id == process.env.OWNER || (message.author.id == "1027069893092315176" && message.channelId == "1361209407400185976"))) number = 10;

        for(let i = 0; i < number; i++) {
            await new Promise((resolve) => {
                setTimeout(() => {
                    resolve(true);
                }, 1000);
            });

            if(freeze && message.author.id != process.env.OWNER) {
                return;
            }

                //@ts-ignore
            await message.channel.send("<:harold:1387316012684410880> <:harold:1387316012684410880> <:harold:1387316012684410880>");
        }
    }

    if(message.content.toLowerCase().includes("big chomp") && message.author.bot == false  && message.guildId != "569988266657316884") {
        const index = message.content.toLowerCase().indexOf("big chomp");

        let numberString = "";

        for(let i = index - 2; i >= 0; i--) {
            if(!isNaN(parseInt(message.content.charAt(i)))) {
                numberString = message.content.charAt(i) + numberString;
            } else {
                break;
            }
        }

        let number = parseInt(numberString);
        if(isNaN(number)) number = 0;

        if(!(number <= 10 || message.author.id == process.env.OWNER || (message.author.id == "1027069893092315176" && message.channelId == "1361209407400185976"))) number = 10;

        for(let i = 0; i < number; i++) {
            await new Promise((resolve) => {
                setTimeout(() => {
                    resolve(true);
                }, 1000);
            });

            if(freeze && message.author.id != process.env.OWNER) {
                return;
            }

                //@ts-ignore
            await message.channel.send("CHOMP");
        }
    }

    if(message.content.toLowerCase().includes("big meow") && message.author.bot == false  && message.guildId != "569988266657316884") {
        const index = message.content.toLowerCase().indexOf("big meow");

        let numberString = "";

        for(let i = index - 2; i >= 0; i--) {
            if(!isNaN(parseInt(message.content.charAt(i)))) {
                numberString = message.content.charAt(i) + numberString;
            } else {
                break;
            }
        }

        let number = parseInt(numberString);
        if(isNaN(number)) number = 0;

        if(!(number <= 10 || message.author.id == process.env.OWNER || (message.author.id == "1027069893092315176" && message.channelId == "1361209407400185976"))) number = 10;

        for(let i = 0; i < number; i++) {
            await new Promise((resolve) => {
                setTimeout(() => {
                    resolve(true);
                }, 1000);
            });

            if(freeze && message.author.id != process.env.OWNER) {
                return;
            }

            //@ts-ignore
            await message.channel.send("MEOW");
        }
    }

    if(message.content.toLowerCase().includes("big otter") && message.author.bot == false  && message.guildId != "569988266657316884") {
        const index = message.content.toLowerCase().indexOf("big otter");

        let numberString = "";

        for(let i = index - 2; i >= 0; i--) {
            if(!isNaN(parseInt(message.content.charAt(i)))) {
                numberString = message.content.charAt(i) + numberString;
            } else {
                break;
            }
        }

        let number = parseInt(numberString);
        if(isNaN(number)) number = 0;

        if(!(number <= 10 || message.author.id == process.env.OWNER || (message.author.id == "1027069893092315176" && message.channelId == "1361209407400185976"))) number = 10;

        for(let i = 0; i < number; i++) {
            await new Promise((resolve) => {
                setTimeout(() => {
                    resolve(true);
                }, 1000);
            });

            if(freeze && message.author.id != process.env.OWNER) {
                return;
            }

            //@ts-ignore
            await message.channel.send("🦦");
        }
    }

    if(message.content.toLowerCase().includes("big kabir") && message.author.bot == false && message.guildId != "569988266657316884") {
        let currentTime = (new Date()).getTime();
        let ratelimit = await getRatelimit("big-kabirs", message.author.id, instance);
        if(ratelimit != undefined && ratelimit > currentTime) {
            await message.reply(`This feature will be available for you to use at <t:${Math.round(ratelimit / 1000)}:T>.`);
        } else {
            const index = message.content.toLowerCase().indexOf("big kabir");

            let numberString = "";

            for(let i = index - 2; i >= 0; i--) {
                if(!isNaN(parseInt(message.content.charAt(i)))) {
                    numberString = message.content.charAt(i) + numberString;
                } else {
                    break;
                }
            }

            let number = parseInt(numberString);
            if(isNaN(number)) number = 0;

            if(!(number <= 10 || message.author.id == process.env.OWNER || (message.author.id == "1027069893092315176" && message.channelId == "1361209407400185976"))) number = 10;

            if(!freeze && number > 0) {
                await setRatelimit("big-kabirs", message.author.id, currentTime + timeout, instance);
            }

            for(let i = 0; i < number; i++) {
                await new Promise((resolve) => {
                    setTimeout(() => {
                        resolve(true);
                    }, 1000);
                });

                if(freeze && message.author.id != process.env.OWNER) {
                    return;
                }

                //@ts-ignore
                await message.channel.send("<@461335771803156510>");
            }
        }
    }


    if(message.content.toLowerCase().startsWith("how long") && message.author.bot == false && message.guildId != "569988266657316884") {
        await message.reply(message.content.replaceAll(" ", "").replaceAll("\t", "").replaceAll("\n", "").replaceAll("]", "").replaceAll("[", "").replaceAll(")", "").replaceAll("(", "").replaceAll(".", "").replaceAll("?", "").replaceAll("!", "").replaceAll("'", "").replaceAll('"', "").replaceAll("`", "").replaceAll("~", "").replaceAll(";", "").replaceAll(",", ""));
    }*/
}
