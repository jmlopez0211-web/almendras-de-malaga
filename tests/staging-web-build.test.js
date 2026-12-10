import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();

async function htmlFiles(directory) {
  const files=[];
  for(const entry of await readdir(directory,{withFileTypes:true})){
    const full=path.join(directory,entry.name);
    if(entry.isDirectory())files.push(...await htmlFiles(full));
    else if(entry.isFile()&&entry.name.toLowerCase().endsWith(".html"))files.push(full);
  }
  return files;
}

test("build de staging copia todas las páginas y protege cada HTML", async () => {
  const build=spawnSync(process.execPath,["scripts/build-staging-web.js"],{cwd:root,encoding:"utf8"});
  assert.equal(build.status,0,build.stderr||build.stdout);
  const required=[
    "index.html","nuestra-historia.html","frutos-secos-profesionales-malaga.html",
    "blog/index.html","productos/almendracrudapiel-almendra-cruda-con-piel.html",
    "categorias/frutos-secos.html"
  ];
  for(const file of required){
    const html=await readFile(path.join(root,"dist",file),"utf8");
    assert.match(html,/noindex,nofollow,noarchive/,file+" sin noindex");
    assert.match(html,/data-staging-safety/,file+" sin guard de staging");
  }
  const files=await htmlFiles(path.join(root,"dist"));
  assert.ok(files.length>=190,"se esperaban las páginas HTML públicas del catálogo y blog");
  for(const file of files){
    const html=await readFile(file,"utf8");
    assert.match(html,/noindex,nofollow,noarchive/,file+" sin noindex");
    assert.match(html,/data-staging-safety/,file+" sin guard de staging");
  }
  const home=await readFile(path.join(root,"dist/index.html"),"utf8");
  assert.match(home,/ENTORNO DE PRUEBAS/);
  assert.match(home,/wa\\.me/);
});
