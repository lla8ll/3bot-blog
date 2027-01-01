import { readFileSync, writeFileSync } from 'node:fs';
const file = 'app/build.gradle';
const source = readFileSync(file, 'utf8');
const pin = 'dependencies { implementation("com.google.guava:guava:33.7.2-android") }';
if (!source.includes('com.android.application')) throw new Error('Expected generated Android app module');
if (source.split(pin).length > 2) throw new Error('Duplicate Guava pin');
if (!source.includes(pin)) writeFileSync(file, source + '\n' + pin + '\n');
