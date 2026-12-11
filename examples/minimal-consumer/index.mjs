import { parseJsonText, stringifyJson } from "@loomrealm/wire";

const gameConfiguration = parseJsonText('{"game":"minimal-consumer","enabled":true}');
console.log(stringifyJson(gameConfiguration));
