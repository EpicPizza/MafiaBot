import { ActivityType, ClientEvents, Events } from "discord.js";
import client from "./client";
import { checkFutureGrace, checkFutureLock } from "../utils/mafia/timing";
import { checkExpiredTimeouts } from "../utils/mafia/timeout";
import { dumpTracking, startup } from "../utils/mafia/tracking";
import { updateStarboard } from "../utils/starboard";
import { getAuthority, getCachedInstances, getInstance, getInstances } from "../utils/instance";
import { websiteListener } from "../utils/website";
import { getRunningGames } from "../utils/mafia/context";

export async function clientReadyHandler(...[]: ClientEvents[Events.ClientReady]) {
    console.log("Bot is ready!");

    client.user?.setActivity({ type: ActivityType.Watching, name: "/games", });

    try {
        const instances = await getCachedInstances();

        await startup(instances);
        await websiteListener();
    } catch(e) {
        console.log(e);
    }

    setInterval(async () => {
        try {
            const instances = await getCachedInstances();

            // Timers belong to each running game.
            await Promise.all(instances.map(async instance => {
                const games = await getRunningGames(instance);

                await Promise.all(games.map(async ctx => {
                    await checkFutureLock(ctx);
                    await checkFutureGrace(ctx);
                    await checkExpiredTimeouts(ctx);
                }));
            }));

            const dump = await dumpTracking();
            
            if(dump) {
                await Promise.all(instances.map(instance =>
                    updateStarboard(instance, dump.messageBatch, dump.reactionBatch).catch(e => console.error(e))
                ));
            }

            if (process.env.DEV == "FALSE") client.user?.setActivity({ type: ActivityType.Watching, name: "/games", });
        } catch (e) {
            console.log(e);
        }
    }, 1000 * 15);
}