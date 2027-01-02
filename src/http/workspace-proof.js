'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const { TraeCNAutomationError }=require('../cdp/errors');

function canonicalWorkspacePath(value) {
  const resolved=path.resolve(value);
  try{return fs.realpathSync(resolved);}catch{return resolved;}
}
function assertWorkspaceSnapshot(projectPath,workspace,{requireExact=false}={}) {
  const requestedPath=typeof projectPath==='string'?projectPath.trim():'';
  if(!requestedPath)return null;
  const normalizedRequestedPath=canonicalWorkspacePath(requestedPath);
  const requestedFolder=path.basename(normalizedRequestedPath);
  const observedFolder=String(workspace?.folderName || '').trim();
  const observedTitle=String(workspace?.title || '').trim();
  const currentFolder=observedFolder && observedTitle===requestedFolder?observedTitle:observedFolder;
  if(!currentFolder)throw TraeCNAutomationError.workspaceContextUnavailable(requestedPath);
  const rawCurrentPath=String(workspace?.rootPath || '').trim();
  const expandedCurrentPath=rawCurrentPath.startsWith('~/')?path.join(os.homedir(),rawCurrentPath.slice(2)):rawCurrentPath;
  const currentPath=expandedCurrentPath && path.isAbsolute(expandedCurrentPath)?canonicalWorkspacePath(expandedCurrentPath):null;
  if(requireExact && !currentPath)throw TraeCNAutomationError.workspaceContextUnavailable(requestedPath);
  if((currentPath && currentPath!==normalizedRequestedPath) || (!currentPath && currentFolder!==requestedFolder)) {
    throw TraeCNAutomationError.projectNotOpen(normalizedRequestedPath,requestedFolder,currentFolder,currentPath);
  }
  return {requestedPath:normalizedRequestedPath,requestedFolder,currentFolder,currentPath};
}
function exactWorkspaceProof(proof) {
  return Boolean(proof?.currentPath && proof?.requestedPath && proof.currentPath===proof.requestedPath);
}
module.exports={canonicalWorkspacePath,assertWorkspaceSnapshot,exactWorkspaceProof};
