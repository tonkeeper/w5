import {Blockchain, BlockchainTransaction, SandboxContract} from '@ton/sandbox';
import { Address, beginCell, Cell, Dictionary, internal, Sender, SendMode, toNano } from '@ton/core';
import { Opcodes, WalletV5 } from '../wrappers/wallet-v5';
import '@ton/test-utils';
import { compile } from '@ton/blueprint';
import { getSecureRandomBytes, KeyPair, keyPairFromSeed, sign } from '@ton/crypto';

import { Blockchain, BlockchainTransaction, SandboxContract } from '@ton-community/sandbox';
import { Address, beginCell, Cell, Dictionary, internal, Sender, SendMode, toNano } from 'ton-core';
import { Opcodes, WalletId, WalletV5 } from '../wrappers/wallet-v5';
import '@ton-community/test-utils';
import { compile } from '@ton-community/blueprint';
import { getSecureRandomBytes, KeyPair, keyPairFromSeed, sign } from 'ton-crypto';
import {
    bufferToBigInt,
    createMsgInternal,
    disableConsoleError,
    packAddress,
    validUntil
} from './utils';
import {
    ActionAddExtension,
    ActionRemoveExtension,
    ActionSendMsg, ActionSetSignatureAuthAllowed,
    packActionsList
} from './actions';
import { TransactionDescriptionGeneric } from '@ton/core/src/types/TransactionDescription';
import { TransactionComputeVm } from '@ton/core/src/types/TransactionComputePhase';
import { buildBlockchainLibraries, LibraryDeployer } from '../wrappers/library-deployer';
import { default as config } from './config';
import { ActionSetCode, ActionSetData } from './test-only-actions';
import { TestWallet, TestWalletFromV5 } from '../wrappers/wallet-v5-test';

// const WALLET_ID = new WalletId({ networkGlobalId: -239, workChain: -1, subwalletNumber: 0 });

describe('Wallet V5 sign auth external', () => {
    let code: Cell;

    beforeAll(async () => {
        code = await compile('wallet_v5');
    });

    let blockchain: Blockchain;
    let walletV5: SandboxContract<TestWallet>;
    let keypair: KeyPair;
    let sender: Sender;
    let seqno: number;

    let ggc: bigint = BigInt(0);
    let walletId = 0;
    function accountForGas(transactions: BlockchainTransaction[]) {
        transactions.forEach(tx => {
            ggc +=
                (
                    (tx?.description as TransactionDescriptionGeneric)
                        ?.computePhase as TransactionComputeVm
                )?.gasUsed ?? BigInt(0);
        });
    }

    afterAll(async () => {
        console.log('EXTERNAL TESTS: Total gas ' + ggc);
    });

    async function deployOtherWallet(
    ) {
        const _keypair = keyPairFromSeed(await getSecureRandomBytes(32));

        const _walletV5 = blockchain.openContract(
            TestWalletFromV5(
            WalletV5.create(
                {
                    walletId: {
                        networkGlobalId: -239,
                    },
                    publicKey: _keypair.publicKey,
                },
            )
            )
        );

        const deployer = await blockchain.treasury('deployer');

        //const deployResult = await _walletV5.sendDeploy(_sender, toNano('0.05'));
        const deployResult   = await deployer.send({
            to: _walletV5.address,
            value: toNano('0.05'),
            init: _walletV5.init
        });
        return { sender: deployer.getSender(), walletV5: _walletV5, keypair: _keypair, deployer, deployResult };
    }

    function createBody(actionsList: Cell) {
        const payload = beginCell()
            .storeUint(Opcodes.auth_signed, 32)
            .storeUint(walletId, 32)
            .storeUint(validUntil(), 32)
            .storeUint(seqno, 32) // seqno
            .storeSlice(actionsList.beginParse())
            .endCell();

        const signature = sign(payload.hash(), keypair.secretKey);
        seqno++;
        return beginCell()
            .storeSlice(payload.beginParse())
            .storeUint(bufferToBigInt(signature), 512)
            .endCell();
    }

    beforeEach(async () => {
        blockchain = await Blockchain.create();
        blockchain.libs = buildBlockchainLibraries([code]);

        keypair = keyPairFromSeed(await getSecureRandomBytes(32));

        walletV5 = blockchain.openContract(
            TestWalletFromV5(
                WalletV5.create(
                    {
                        publicKey: keypair.publicKey,
                        walletId: {
                            networkGlobalId: -239,
                            context: {
                                workchain: 0,
                                walletVersion: 'v5r1',
                                subwalletNumber: 42
                            }
                        }
                    },
                )
            )
        );

        const deployer = await blockchain.treasury('deployer');

        // const deployResult = await walletV5.sendDeploy(sender, toNano('0.05'));

        const deployResult = await deployer.send({
            to: walletV5.address,
            value: toNano('0.05'),
            init: walletV5.init
        });
        expect(deployResult.transactions).toHaveTransaction({
            from: deployer.address,
            to: walletV5.address,
            deploy: true,
            success: true
        });
        walletId = await walletV5.getWalletId();

        seqno = 0;
    });

    it('Send a simple transfer', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const sendTxMsg = beginCell()
            .storeUint(0x10, 6)
            .storeAddress(testReceiver)
            .storeCoins(forwardValue)
            .storeUint(0, 1 + 4 + 4 + 64 + 32 + 1 + 1)
            .storeRef(beginCell().endCell())
            .endCell();

        const sendTxactionAction = beginCell()
            .storeUint(Opcodes.action_send_msg, 32)
            .storeInt(SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS, 8)
            .storeInt(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, 8)
            .storeRef(sendTxMsg)
            .endCell();

        const actionsList = beginCell()
            .storeMaybeRef(
                beginCell()
                    .storeRef(beginCell().endCell()) // empty child - end of action list
                    .storeSlice(sendTxactionAction.beginParse())
                    .endCell()
            )
            .storeUint(0, 1) // no other_actions
            .endCell();

        if (config.microscope)
            blockchain.verbosity = {
                ...blockchain.verbosity,
                blockchainLogs: true,
                vmLogs: 'vm_logs_gas',
                debugLogs: true,
                print: true
            };

        const receipt = await walletV5.send(createBody(actionsList));

        if (config.microscope)
            blockchain.verbosity = {
                ...blockchain.verbosity,
                blockchainLogs: false,
                vmLogs: 'none',
                debugLogs: false,
                print: false
            };

        expect(receipt.transactions.length).toEqual(2);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver,
            value: forwardValue
        });

        const fee = receipt.transactions[1].totalFees.coins;
        console.debug(
            'SINGLE EXTERNAL TRANSFER GAS USED:',
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).gasUsed
        );

        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);
    });

    it('Add an extension', async () => {
        const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');

        const addExtensionAction = beginCell()
            .storeUint(Opcodes.action_extended_add_extension, 8)
            .storeAddress(testExtension)
            .endCell();

        const actionsList = beginCell()
            .storeUint(0, 1) // no c5 actions
            .storeUint(1, 1) // have other actions
            .storeSlice(addExtensionAction.beginParse())
            .endCell();

        const receipt = await walletV5.send(createBody(actionsList));

        expect(receipt.transactions.length).toEqual(1);
        accountForGas(receipt.transactions);

        const extensions = await walletV5.getExtensions();
        const extensionsDict = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            extensions
        );

        expect(extensionsDict.size).toEqual(1);

        const dictValue = extensionsDict.get(packAddress(testExtension));
        expect(dictValue).toEqual(-1n);
    });

    it('Send single transfers to a deployed wallet', async () => {
        const forwardValue = toNano(0.001);

        const { walletV5: receiver } = await deployOtherWallet();

        const receiverBalanceBefore = (await blockchain.getContract(receiver.address)).balance;

        const msg = internal({ to: receiver.address, value: forwardValue });

        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const receipt = await walletV5.send(createBody(actionsList));

        expect(receipt.transactions.length).toEqual(2);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: receiver.address,
            value: forwardValue
        });

        const fee = receipt.transactions[1].totalFees.coins;

        const receiverBalanceAfter = (await blockchain.getContract(receiver.address)).balance;

        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);
    });

    it('Send two transfers', async () => {
        const testReceiver1 = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue1 = toNano(0.001);

        const { walletV5: testReceiver2Wallet } = await deployOtherWallet();

        const testReceiver2 = testReceiver2Wallet.address;
        const forwardValue2 = toNano(0.002);

        const receiver1BalanceBefore = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceBefore = (await blockchain.getContract(testReceiver2)).balance;

        const msg1 = createMsgInternal({ dest: testReceiver1, value: forwardValue1 });
        const msg2 = createMsgInternal({ dest: testReceiver2, value: forwardValue2, bounce: true });

        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg1),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg2)
        ]);

        const receipt = await walletV5.send(createBody(actionsList));

        expect(receipt.transactions.length).toEqual(3);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver1,
            value: forwardValue1
        });

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver2,
            value: forwardValue2
        });

        const fee1 = receipt.transactions[1].totalFees.coins;
        const fee2 = receipt.transactions[2].totalFees.coins;

        const receiver1BalanceAfter = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceAfter = (await blockchain.getContract(testReceiver2)).balance;

        expect(receiver1BalanceAfter).toEqual(receiver1BalanceBefore + forwardValue1 - fee1);
        expect(receiver2BalanceAfter).toEqual(receiver2BalanceBefore + forwardValue2 - fee2);
    });

    it('Add two extensions and do a transfer', async () => {
        const testExtension1 = Address.parse('EQA2pT4d8T7TyRsjW2BpGpGYga-lMA4JjQb4D2tc1PXMX5Bf');
        const testExtension2 = Address.parse('EQCgYDKqfTh7zVj9BQwOIPs4SuOhM7wnIjb6bdtM2AJf_Z9G');

        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actionsList = packActionsList([
            new ActionAddExtension(testExtension1),
            new ActionAddExtension(testExtension2),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const receipt = await walletV5.send(createBody(actionsList));

        expect(receipt.transactions.length).toEqual(2);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver,
            value: forwardValue
        });

        const fee = receipt.transactions[1].totalFees.coins;
        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);

        const extensionsDict = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );

        expect(extensionsDict.size).toEqual(2);
        accountForGas(receipt.transactions);

        expect(extensionsDict.get(packAddress(testExtension1))).toEqual(
            -1n
        );
        expect(extensionsDict.get(packAddress(testExtension2))).toEqual(
           -1n
        );
            BigInt(testExtension2.workChain)
        );
    });

    it('Set data and do two transfers', async () => {
        const testReceiver1 = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue1 = toNano(0.001);

        const testReceiver2 = Address.parse('EQCgYDKqfTh7zVj9BQwOIPs4SuOhM7wnIjb6bdtM2AJf_Z9G');
        const forwardValue2 = toNano(0.0012);

        const receiver1BalanceBefore = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceBefore = (await blockchain.getContract(testReceiver2)).balance;

        const msg1 = createMsgInternal({ dest: testReceiver1, value: forwardValue1 });
        const msg2 = createMsgInternal({ dest: testReceiver2, value: forwardValue2 });

        const actionsList = packActionsList([
            new ActionSetData(beginCell().storeUint(239, 32).endCell()),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg1),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg2)
        ]);

        const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));

        expect(receipt.transactions.length).toEqual(3);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver1,
            value: forwardValue1
        });

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver2,
            value: forwardValue2
        });

        const fee1 = receipt.transactions[1].totalFees.coins;
        const fee2 = receipt.transactions[2].totalFees.coins;

        const receiver1BalanceAfter = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceAfter = (await blockchain.getContract(testReceiver2)).balance;
        expect(receiver1BalanceAfter).toEqual(receiver1BalanceBefore + forwardValue1 - fee1);
        expect(receiver2BalanceAfter).toEqual(receiver2BalanceBefore + forwardValue2 - fee2);

        const storedSeqno = await walletV5.getSeqno();
        expect(storedSeqno).toEqual(239);
    });

    it('Send 255 transfers and do set data', async () => {
        await (
            await blockchain.treasury('mass-messages')
        ).send({ to: walletV5.address, value: toNano(100) });

        const range = [...new Array(255)].map((_, index) => index);

        const receivers = range.map(i => Address.parseRaw('0:' + i.toString().padStart(64, '0')));
        const balancesBefore = (
            await Promise.all(receivers.map(r => blockchain.getContract(r)))
        ).map(i => i.balance);

        const forwardValues = range.map(i => BigInt(toNano(0.000001 * i)));

        const msges = receivers.map((dest, i) =>
            createMsgInternal({ dest: dest, value: forwardValues[i] })
        );

        const actionsList = packActionsList([
            new ActionSetData(beginCell().storeUint(239, 32).endCell()),
            ...msges.map(
                msg => new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
            )
        ]);

        const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));

        expect(receipt.transactions.length).toEqual(range.length + 1);
        accountForGas(receipt.transactions);

        receivers.forEach((to, i) => {
            expect(receipt.transactions).toHaveTransaction({
                from: walletV5.address,
                to,
                value: forwardValues[i]
            });
        });

        const balancesAfter = (
            await Promise.all(receivers.map(r => blockchain.getContract(r)))
        ).map(i => i.balance);

        const fees = receipt.transactions.slice(1).map(tx => tx.totalFees.coins);

        balancesAfter.forEach((balanceAfter, i) => {
            expect(balanceAfter).toEqual(balancesBefore[i] + forwardValues[i] - fees[i]);
        });

        const storedSeqno = await walletV5.getSeqno();
        expect(storedSeqno).toEqual(239);
    });

    it('Remove extension', async () => {
        const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');

        const actionsList1 = packActionsList([new ActionAddExtension(testExtension)]);
        const receipt1 = await walletV5.send(createBody(actionsList1));
        const extensionsDict1 = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );
        expect(extensionsDict1.size).toEqual(1);
        expect(extensionsDict1.get(packAddress(testExtension))).toEqual(
            -1n
        );

        const actionsList2 = packActionsList([new ActionRemoveExtension(testExtension)]);
        const receipt2 = await walletV5.send(createBody(actionsList2));
        const extensionsDict2 = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );

        expect(extensionsDict2.size).toEqual(0);
        expect(extensionsDict2.get(packAddress(testExtension))).toEqual(undefined);

        accountForGas(receipt1.transactions);
        accountForGas(receipt2.transactions);
    });

    it('Should fail SetData action', async () => {
        const cell = beginCell().endCell();

        const actionsList = packActionsList([
            new ActionSetData(cell)
        ]);
        const receipt = await walletV5.send(createBody(actionsList));

        expect(
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(141);
    });
        const mesagesCell = beginCell()
            .storeUint(0, 8)
            .storeUint(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, 8)
            .storeRef(sendTxMsg)
            .endCell();

    it('Should fail SetCode action', async () => {
        const cell = beginCell().endCell();

        const actionsList = packActionsList([
            new ActionSetCode(cell)
        ]);
        const receipt = await walletV5.send(createBody(actionsList));

        expect(
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(9);
    });

    it('Should fail adding existing extension', async () => {
        const testExtension = Address.parseRaw('0:' + '0'.repeat(64));

        const actionsList1 = packActionsList([new ActionAddExtension(testExtension)]);
        const receipt1 = await walletV5.send(createBody(actionsList1));
        accountForGas(receipt1.transactions);
        const extensionsDict1 = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );
        expect(extensionsDict1.size).toEqual(1);
        expect(extensionsDict1.get(packAddress(testExtension))).toEqual(
            -1n
        );

        const actionsList2 = packActionsList([new ActionAddExtension(testExtension)]);
        const receipt = await walletV5.send(createBody(actionsList2));

        expect(
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(139);

        const extensionsDict2 = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );
        expect(extensionsDict2.size).toEqual(1);
        expect(extensionsDict2.get(packAddress(testExtension))).toEqual(
            -1n
        );
    });

    it('Should fail removing not existing extension', async () => {
        const testExtension = Address.parseRaw('0:' + '0'.repeat(64));

        const actionsList = packActionsList([new ActionRemoveExtension(testExtension)]);
        const receipt = await walletV5.send(createBody(actionsList));

        expect(
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(140);

        const extensionsDict = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );
        expect(extensionsDict.size).toEqual(0);
        expect(extensionsDict.get(packAddress(testExtension))).toEqual(undefined);
    });

    it('Should fail if signature is invalid: wrong payload signed', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;
        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });
        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const vu = validUntil();

        const payload = beginCell()
            .storeUint(walletId, 32)
            .storeUint(vu, 32)
            .storeUint(seqno, 32) // seqno
            .storeSlice(actionsList.beginParse())
            .endCell();

        const fakePayload = beginCell()
            .storeUint(Opcodes.auth_signed, 32)
            .storeUint(walletId, 32)
            .storeUint(vu, 32)
            .storeUint(seqno + 1, 32) // seqno
            .storeSlice(actionsList.beginParse())
            .endCell();

        const signature = sign(fakePayload.hash(), keypair.secretKey);
        const body = beginCell()
            .storeSlice(payload.beginParse())
            .storeUint(bufferToBigInt(signature), 512)
            .endCell();

        await disableConsoleError(() =>
            expect(walletV5.send(body)).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('Should fail if signature is invalid: wrong private key used', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;
        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });
        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const payload = beginCell()
            .storeUint(Opcodes.auth_signed, 32)
            .storeUint(walletId, 32)
            .storeUint(validUntil(), 32)
            .storeUint(seqno, 32) // seqno
            .storeSlice(actionsList.beginParse())
            .endCell();

        const fakeKeypair = keyPairFromSeed(await getSecureRandomBytes(32));

        const signature = sign(payload.hash(), fakeKeypair.secretKey);
        const body = beginCell()
            .storeSlice(payload.beginParse())
            .storeUint(bufferToBigInt(signature), 512)
            .endCell();

        await disableConsoleError(() =>
            expect(walletV5.send(body)).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('Should fail if seqno is invalid', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;
        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });
        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const payload = beginCell()
            .storeUint(Opcodes.auth_signed, 32)
            .storeUint(walletId, 32)
            .storeUint(validUntil(), 32)
            .storeUint(seqno + 1, 32) // seqno
            .storeSlice(actionsList.beginParse())
            .endCell();

        const signature = sign(payload.hash(), keypair.secretKey);
        const body = beginCell()
            .storeSlice(payload.beginParse())
            .storeUint(bufferToBigInt(signature), 512)
            .endCell();

        await disableConsoleError(() =>
            expect(walletV5.send(body)).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('Should fail if valid_until is expired', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;
        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });
        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const payload = beginCell()
            .storeUint(Opcodes.auth_signed, 32)
            .storeUint(walletId, 32)
            .storeUint(Math.round(Date.now() / 1000) - 600, 32)
            .storeUint(seqno, 32)
            .storeSlice(actionsList.beginParse())
            .endCell();

        const signature = sign(payload.hash(), keypair.secretKey);
        const body = beginCell()
            .storeSlice(payload.beginParse())
            .storeUint(bufferToBigInt(signature), 512)
            .endCell();

        await disableConsoleError(() =>
            expect(walletV5.send(body)).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('Should fail if walletId id is wrong', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;
        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });
        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const payload = beginCell()
            .storeUint(Opcodes.auth_signed, 32)
            .storeUint(1, 32)
            .storeUint(validUntil(), 32)
            .storeUint(seqno, 32)
            .storeSlice(actionsList.beginParse())
            .endCell();

        const signature = sign(payload.hash(), keypair.secretKey);
        const body = beginCell()
            .storeSlice(payload.beginParse())
            .storeUint(bufferToBigInt(signature), 512)
            .endCell();

        await disableConsoleError(() =>
            expect(walletV5.send(body)).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('Should skip message if auth kind is wrong', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;
        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });
        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const payload = beginCell() // auth_signed_internal used instead of auth_signed
            .storeUint(Opcodes.auth_signed_internal, 32)
            .storeUint(walletId, 32)
            .storeUint(validUntil(), 32)
            .storeUint(seqno, 32)
            .storeSlice(actionsList.beginParse())
            .endCell();

        const signature = sign(payload.hash(), keypair.secretKey);
        const body = beginCell()
            .storeSlice(payload.beginParse())
            .storeUint(bufferToBigInt(signature), 512)
            .endCell();

        await disableConsoleError(() =>
            expect(
                walletV5.send(
                    beginCell().storeSlice(body.beginParse()).endCell()
                )
            ).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('Should skip message if auth kind not given', async () => {
        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;

        await disableConsoleError(() =>
            expect(walletV5.send(beginCell().endCell())).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('Should skip message with simple text comment', async () => {
        const walletBalanceBefore = (await blockchain.getContract(walletV5.address)).balance;

        await disableConsoleError(() =>
            expect(
                walletV5.send(
                    beginCell().storeUint(0, 32).storeStringTail('Hello world').endCell()
                )
            ).rejects.toThrow()
        );

        const walletBalanceAfter = (await blockchain.getContract(walletV5.address)).balance;

        expect(walletBalanceBefore).toEqual(walletBalanceAfter);
    });

    it('only_extension_can_change_signature_mode', async () => {
        const actionsList = packActionsList([
            new ActionSetSignatureAuthAllowed(false)
        ]);
        const receipt = await walletV5.send(createBody(actionsList));

    it('Should throw is actions list contains send_raw_msg without IGNORE_ERRORS flag', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.CARRY_ALL_REMAINING_BALANCE, msg)
        ]);

        const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));

        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;

        expect(receipt.transactions.length).toEqual(1);
        expect(
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(146); // only_extension_can_change_signature_mode

        const isSignatureAuthAllowed = await walletV5.getIsSecretKeyAuthEnabled();
        expect(isSignatureAuthAllowed).toEqual(true);
    });

    // it('Should fail allowing signature auth when allowed', async () => {
    //     const actionsList = packActionsList([
    //         new ActionSetSignatureAuthAllowed(true)
    //     ]);
    //     const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));
    //
    //     expect(
    //         (
    //             (receipt.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(43);
    //
    //     const isSignatureAuthAllowed = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed).toEqual(-1);
    // });

    // it('Should add ext and disallow signature auth', async () => {
    //     const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
    //
    //     const actionsList = packActionsList([
    //         new ActionAddExtension(testExtension),
    //         new ActionSetSignatureAuthAllowed(false)
    //     ]);
    //     const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));
    //     accountForGas(receipt.transactions);
    //
    //     expect(
    //         (
    //             (receipt.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(0);
    //
    //     const isSignatureAuthAllowed = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed).toEqual(0);
    //
    //     const contract_seqno = await walletV5.getSeqno();
    //     expect(contract_seqno).toEqual(seqno);
    // });

    // it('Should add ext and disallow signature auth in separate txs', async () => {
    //     const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
    //
    //     const actionsList = packActionsList([
    //         new ActionAddExtension(testExtension)
    //     ]);
    //     const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));
    //     accountForGas(receipt.transactions);
    //
    //     expect(
    //         (
    //             (receipt.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(0);
    //
    //     const extensionsDict = Dictionary.loadDirect(
    //         Dictionary.Keys.BigUint(256),
    //         Dictionary.Values.BigInt(1),
    //         await walletV5.getExtensions()
    //     );
    //
    //     expect(extensionsDict.size).toEqual(1);
    //
    //     expect(extensionsDict.get(packAddress(testExtension))).toEqual(
    //         -1n
    //     );
    //
    //     const isSignatureAuthAllowed = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed).toEqual(-1);
    //
    //     const actionsList2 = packActionsList([
    //         new ActionSetSignatureAuthAllowed(false)
    //     ]);
    //     const receipt2 = await walletV5.sendExternalSignedMessage(createBody(actionsList2));
    //     accountForGas(receipt2.transactions);
    //
    //     expect(
    //         (
    //             (receipt2.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(0);
    //
    //     const isSignatureAuthAllowed2 = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed2).toEqual(0);
    //
    //     const contract_seqno = await walletV5.getSeqno();
    //     expect(contract_seqno).toEqual(seqno);
    // });
    //
    // it('Should add ext, disallow sign, allow sign, remove ext in one tx; send in other', async () => {
    //     const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
    //
    //     const actionsList = packActionsList([
    //         new ActionAddExtension(testExtension),
    //         new ActionSetSignatureAuthAllowed(false),
    //         new ActionSetSignatureAuthAllowed(true),
    //         new ActionRemoveExtension(testExtension)
    //     ]);
    //     const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));
    //     accountForGas(receipt.transactions);
    //
    //     expect(
    //         (
    //             (receipt.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(0);
    //
    //     const isSignatureAuthAllowed = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed).toEqual(-1);
    //
    //     const contract_seqno = await walletV5.getSeqno();
    //     expect(contract_seqno).toEqual(seqno);
    //
    //     const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
    //     const forwardValue = toNano(0.001);
    //
    //     const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;
    //
    //     const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });
    //
    //     const actionsList2 = packActionsList([
    //         new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg)
    //     ]);
    //
    //     const receipt2 = await walletV5.sendExternalSignedMessage(createBody(actionsList2));
    //
    //     expect(receipt2.transactions.length).toEqual(2);
    //     accountForGas(receipt2.transactions);
    //
    //     expect(receipt2.transactions).toHaveTransaction({
    //         from: walletV5.address,
    //         to: testReceiver,
    //         value: forwardValue
    //     });
    //
    //     const fee = receipt2.transactions[1].totalFees.coins;
    //     const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
    //     expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);
    // });
    //
    // it('Should fail removing last extension with signature auth disabled', async () => {
    //     const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
    //
    //     const actionsList = packActionsList([
    //         new ActionAddExtension(testExtension),
    //         new ActionSetSignatureAuthAllowed(false),
    //         new ActionRemoveExtension(testExtension)
    //     ]);
    //     const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));
    //     accountForGas(receipt.transactions);
    //
    //     expect(
    //         (
    //             (receipt.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(44);
    //
    //     const isSignatureAuthAllowed = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed).toEqual(-1);
    // });
    //
    // it('Should fail disallowing signature auth twice in tx', async () => {
    //     const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
    //
    //     const actionsList = packActionsList([
    //         new ActionAddExtension(testExtension),
    //         new ActionSetSignatureAuthAllowed(false),
    //         new ActionSetSignatureAuthAllowed(false)
    //     ]);
    //     const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));
    //     accountForGas(receipt.transactions);
    //
    //     expect(
    //         (
    //             (receipt.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(43);
    //
    //     const isSignatureAuthAllowed = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed).toEqual(-1); // throw when handling, packet is dropped
    // });
    //
    // it('Should add ext, disallow sig auth; fail different signed tx', async () => {
    //     const testExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
    //
    //     const actionsList = packActionsList([
    //         new ActionAddExtension(testExtension),
    //         new ActionSetSignatureAuthAllowed(false)
    //     ]);
    //     const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));
    //     accountForGas(receipt.transactions);
    //
    //     expect(
    //         (
    //             (receipt.transactions[0].description as TransactionDescriptionGeneric)
    //                 .computePhase as TransactionComputeVm
    //         ).exitCode
    //     ).toEqual(0);
    //
    //     const extensionsDict = Dictionary.loadDirect(
    //         Dictionary.Keys.BigUint(256),
    //         Dictionary.Values.BigInt(1),
    //         await walletV5.getExtensions()
    //     );
    //
    //     expect(extensionsDict.size).toEqual(1);
    //
    //     expect(extensionsDict.get(packAddress(testExtension))).toEqual(
    //         -1n
    //     );
    //
    //     const isSignatureAuthAllowed = await walletV5.getIsSignatureAuthAllowed();
    //     expect(isSignatureAuthAllowed).toEqual(0);
    //
    //     const contract_seqno = await walletV5.getSeqno();
    //     expect(contract_seqno).toEqual(seqno);
    //
    //     await disableConsoleError(() =>
    //         expect(walletV5.sendExternalSignedMessage(createBody(packActionsList([])))).rejects.toThrow()
    //     );
    // });
        ).toEqual(37);
        expect(receiverBalanceBefore).toEqual(receiverBalanceAfter);
    });

    it('Should skip all transfers is actions list contains send_raw_msg without IGNORE_ERRORS flag', async () => {
        const testReceiver1 = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const testReceiver2 = Address.parse('Ef8j2KMyfpO6GEmt168K2KFohbxRcmKAa0wLBVdFAyYwhAHs');
        const forwardValue = toNano(0.001);

        const receiver1BalanceBefore = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceBefore = (await blockchain.getContract(testReceiver2)).balance;

        const msg1 = createMsgInternal({ dest: testReceiver1, value: forwardValue });
        const msg2 = createMsgInternal({ dest: testReceiver2, value: forwardValue });

        const actionsList = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg1),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg2)
        ]);

        const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));

        const receiver1BalanceAfter = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceAfter = (await blockchain.getContract(testReceiver2)).balance;

        expect(receipt.transactions.length).toEqual(1);
        expect(
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(37);

        expect(receiver1BalanceBefore).toEqual(receiver1BalanceAfter);
        expect(receiver2BalanceBefore).toEqual(receiver2BalanceAfter);
    });

    it('Should skip extended action if actions list contains send_raw_msg without IGNORE_ERRORS flag', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const extensionAddress = Address.parse('Ef8j2KMyfpO6GEmt168K2KFohbxRcmKAa0wLBVdFAyYwhAHs');
        const forwardValue = toNano(0.001);

        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;
        const extensionsBefore = await walletV5.getExtensionsArray();
        expect(extensionsBefore.length).toEqual(0);

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actionsList = packActionsList([
            new ActionAddExtension(extensionAddress),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg)
        ]);

        const receipt = await walletV5.sendExternalSignedMessage(createBody(actionsList));

        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;

        expect(receipt.transactions.length).toEqual(1);
        expect(
            (
                (receipt.transactions[0].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(37);
        expect(receiverBalanceBefore).toEqual(receiverBalanceAfter);

        const extensionsAfter = await walletV5.getExtensionsArray();
        expect(extensionsAfter.length).toEqual(0);
    });
});
