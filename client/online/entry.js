'use strict';
// Entry point added by the RL Career Online patch. It starts the online module
// and then hands control to the original app unchanged. Any failure in the
// online module is logged and never blocks the career mode from starting.
//
// Live scrims play with the same bots as a career match. The Hub builds those in
// functions inside its main.js that it does not export, so while that file loads, one
// line is added to the end of the code in memory: a getter for those functions, kept
// on a global the online module reads. The file on disk is not changed, and if the
// Hub's code is not what the line expects, the getter just reports nothing.
const Module = require('module');
const path = require('path');

const HUB_MAIN = path.join(process.resourcesPath || '', 'app.asar', 'main.js').toLowerCase();
const EXPOSE = `
;try{Object.defineProperty(globalThis,'__rlCareerOnlineHub',{configurable:true,value:()=>({
  botCarFor:typeof botCarFor==='function'?botCarFor:null,
  rlbotEnv:typeof rlbotEnv==='function'?rlbotEnv:null,
  paths:typeof paths!=='undefined'?paths:null,
  machine:typeof machine!=='undefined'?machine:null,
  state:typeof state!=='undefined'?state:null})});}catch(e){}
`;
const compile = Module.prototype._compile;
Module.prototype._compile = function (content, filename) {
  if (typeof filename === 'string' && filename.toLowerCase() === HUB_MAIN) {
    Module.prototype._compile = compile;
    return compile.call(this, content + EXPOSE, filename);
  }
  return compile.call(this, content, filename);
};

try {
  require('./main').init();
} catch (e) {
  console.error('[online] init failed:', e);
}
require('../bootstrap.js');
