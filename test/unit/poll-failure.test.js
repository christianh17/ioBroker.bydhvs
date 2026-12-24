'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const crc = require('crc');
const sinon = createRequire(require.resolve('@iobroker/testing'))('sinon');

function packet(changes = {}) {
    const data = Buffer.alloc(135);
    data[0] = 1;
    data[1] = 3;
    data[2] = 130;
    for (const [offset, value] of Object.entries(changes)) {
        data[Number(offset)] = value;
    }
    const checksum = crc.crc16modbus(data.subarray(0, -2));
    data.writeUInt16LE(checksum, data.length - 2);
    return data;
}

function createHarness(scenarios) {
    const sockets = [];
    class Socket extends EventEmitter {
        constructor() {
            super();
            this.scenario = scenarios[sockets.length];
            this.writes = 0;
            sockets.push(this);
        }

        setTimeout(ms) {
            this.timeout = ms;
            this.armTimeout();
        }

        armTimeout() {
            clearTimeout(this.timer);
            if (!this.scenario.noTimeout) {
                this.timer = setTimeout(() => this.emit('timeout'), this.timeout);
            }
        }

        connect(_port, _host, callback) {
            if (!this.scenario.connectTimeout) {
                setTimeout(callback, 1);
            }
        }

        write() {
            this.armTimeout();
            const response = this.scenario.responses[this.writes++];
            if (response) {
                setTimeout(() => {
                    if (!this.destroyed) {
                        this.armTimeout();
                        this.emit('data', response);
                    }
                }, 1);
            }
            if (this.writes === this.scenario.closeAfterWrite) {
                setTimeout(() => this.emit('close', false), 20);
            }
        }

        destroy() {
            this.destroyed = true;
            clearTimeout(this.timer);
            setTimeout(() => this.emit('close', false), 0);
        }
    }

    class Adapter {
        constructor(options) {
            this.config = options;
            this.states = {};
            this.errors = [];
            this.log = {
                debug() {}, silly() {}, info() {}, warn() {},
                error: message => this.errors.push(message),
            };
        }
        on() {}
        setState(id, val) { this.states[id] = val; }
        async setStateChangedAsync(id, state) { this.states[id] = state.val; }
    }

    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'main.js'), 'utf8');
    const module = { exports: {} };
    const mockRequire = name => {
        if (name === '@iobroker/adapter-core') {
            return { Adapter };
        }
        if (name === 'node:net') {
            return { Socket };
        }
        if (name === './lib/crud') {
            return { setObjects() {}, setObjectsCells() {} };
        }
        if (name.startsWith('./')) {
            return require(path.join(__dirname, '..', '..', name));
        }
        return require(name);
    };
    const run = vm.runInThisContext(`(function(require, module, exports) { ${source}\n})`);
    run(mockRequire, module, module.exports);
    const adapter = module.exports({
        ConfIPAdress: '127.0.0.1',
        ConfPollInterval: 30,
        ConfBydTowerCount: 2,
        ConfBatDetails: true,
        ConfDetailshowoften: 5,
        ConfMaxRetries: 1,
    });
    adapter.startQuery = () => {};
    return { adapter, sockets };
}

const identification = packet({ 5: 0x33, 36: 0x24 });
const system = packet({ 5: 42 });
const type = packet({ 5: 2 });
const nop = packet();
const tower = packet({ 5: 0x0d, 6: 0xac, 101: 0x0c, 102: 0xe4 });
const firstTower = [identification, system, type, nop, nop, tower, nop, nop, nop];
const secondTower = [nop, nop, tower, nop, nop, nop];

describe('Polling failure handling', () => {
    let clock;
    beforeEach(() => { clock = sinon.useFakeTimers(); });
    afterEach(() => { clock.restore(); });

    it('times out a connection attempt and allows the next poll', async () => {
        const { adapter, sockets } = createHarness([
            { connectTimeout: true },
            { responses: firstTower.concat(secondTower) },
        ]);
        await adapter.onReady();
        const first = adapter.pollQuery();
        await clock.tickAsync(2100);
        await first;
        assert.strictEqual(adapter.states['info.connection'], false);
        assert.strictEqual(adapter.states['info.socketConnection'], false);
        assert.strictEqual(adapter.states['State.SOC'], undefined);
        assert.ok(adapter.errors.some(message => message.includes('Timeout')));

        const second = adapter.pollQuery();
        await clock.tickAsync(25000);
        await second;
        assert.strictEqual(sockets.length, 2);
        assert.strictEqual(adapter.states['info.socketConnection'], true);
        assert.strictEqual(adapter.states['Diagnosis.Tower_2.mVoltMax'], 3500);
    });

    it('publishes the base data and completed tower only, then retries details next cycle', async () => {
        const { adapter } = createHarness([
            { responses: firstTower.concat(secondTower.slice(0, 3)) },
            { responses: firstTower.concat(secondTower) },
        ]);
        await adapter.onReady();
        adapter.states['Diagnosis.Tower_2.mVoltMax'] = 3200;
        adapter.states['CellDetails.Tower_2.CellVolt001'] = 3150;
        const first = adapter.pollQuery();
        await clock.tickAsync(35000);
        await first;
        assert.strictEqual(adapter.states['info.connection'], false);
        assert.strictEqual(adapter.states['info.socketConnection'], false);
        assert.notStrictEqual(adapter.states['State.SOC'], undefined);
        assert.strictEqual(adapter.states['Diagnosis.Tower_1.mVoltMax'], 3500);
        assert.strictEqual(adapter.states['Diagnosis.Tower_2.mVoltMax'], 3200);
        assert.strictEqual(adapter.states['CellDetails.Tower_2.CellVolt001'], 3150);

        const second = adapter.pollQuery();
        await clock.tickAsync(25000);
        await second;
        assert.strictEqual(adapter.states['info.connection'], true);
        assert.strictEqual(adapter.states['info.socketConnection'], true);
        assert.strictEqual(adapter.states['Diagnosis.Tower_2.mVoltMax'], 3500);
    });

    it('does not publish an incomplete first tower', async () => {
        const { adapter } = createHarness([{ responses: firstTower.slice(0, 6) }]);
        await adapter.onReady();
        const poll = adapter.pollQuery();
        await clock.tickAsync(20000);
        await poll;
        assert.notStrictEqual(adapter.states['State.SOC'], undefined);
        assert.strictEqual(adapter.states['Diagnosis.Tower_1.mVoltMax'], undefined);
        assert.strictEqual(adapter.states['CellDetails.Tower_1.CellVolt001'], undefined);
        assert.strictEqual(adapter.states['info.socketConnection'], false);
    });

    it('does not publish an incomplete extended-cell read', async () => {
        const responses = firstTower.slice();
        responses[0] = packet({ 5: 0x33, 36: 0x25 });
        const { adapter } = createHarness([{ responses }]);
        await adapter.onReady();
        const poll = adapter.pollQuery();
        await clock.tickAsync(20000);
        await poll;
        assert.notStrictEqual(adapter.states['State.SOC'], undefined);
        assert.strictEqual(adapter.states['Diagnosis.Tower_1.mVoltMax'], undefined);
        assert.strictEqual(adapter.states['info.socketConnection'], false);
    });

    it('reports an exhausted Modbus retry as a partial failure', async () => {
        const exception = Buffer.from('0190044dc3', 'hex');
        const { adapter } = createHarness([{ responses: firstTower.concat([exception, exception]) }]);
        await adapter.onReady();
        const poll = adapter.pollQuery();
        await clock.tickAsync(20000);
        await poll;
        assert.strictEqual(adapter.states['Diagnosis.Tower_1.mVoltMax'], 3500);
        assert.strictEqual(adapter.states['Diagnosis.Tower_2.mVoltMax'], undefined);
        assert.strictEqual(adapter.states['info.connection'], false);
        assert.strictEqual(adapter.states['info.socketConnection'], false);
    });

    it('handles a peer disconnect between packets and retries next cycle', async () => {
        const { adapter } = createHarness([
            { responses: firstTower, closeAfterWrite: 3 },
            { responses: firstTower.concat(secondTower) },
        ]);
        await adapter.onReady();
        const first = adapter.pollQuery();
        await clock.tickAsync(2000);
        await first;
        assert.notStrictEqual(adapter.states['State.SOC'], undefined);
        assert.strictEqual(adapter.states['info.socketConnection'], false);

        const second = adapter.pollQuery();
        await clock.tickAsync(25000);
        await second;
        assert.strictEqual(adapter.states['info.socketConnection'], true);
        assert.strictEqual(adapter.states['Diagnosis.Tower_2.mVoltMax'], 3500);
    });

    it('cancels a stuck poll before the watchdog starts a new one', async () => {
        const { adapter } = createHarness([
            { responses: firstTower.slice(0, 6), noTimeout: true },
            { responses: firstTower.concat(secondTower) },
        ]);
        await adapter.onReady();
        const first = adapter.pollQuery();
        await clock.tickAsync(91000);
        const second = adapter.pollQuery();
        await clock.tickAsync(25000);
        await Promise.all([first, second]);
        assert.strictEqual(adapter.states['info.socketConnection'], true);
        assert.strictEqual(adapter.states['Diagnosis.Tower_2.mVoltMax'], 3500);
    });
});
