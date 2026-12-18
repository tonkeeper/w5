import {Blockchain, BlockchainTransaction, SandboxContract} from '@ton/sandbox';
import { Address, beginCell, Cell, Dictionary, Sender, SendMode, toNano } from '@ton/core';
import { Opcodes, WalletV5 } from '../wrappers/wallet-v5';
import '@ton/test-utils';
import { compile } from '@ton/blueprint';
import { getSecureRandomBytes, KeyPair, keyPairFromSeed, sign } from '@ton/crypto';
import { Blockchain, BlockchainTransaction, SandboxContract } from '@ton-community/sandbox';
import { Address, beginCell, Cell, Dictionary, Sender, SendMode, toNano } from 'ton-core';
import { WalletId, WalletV5 } from '../wrappers/wallet-v5';
import '@ton-community/test-utils';
import { compile } from '@ton-community/blueprint';
import { getSecureRandomBytes, KeyPair, keyPairFromSeed, sign } from 'ton-crypto';
import { bufferToBigInt, createMsgInternal, packAddress, validUntil } from './utils';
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
import { storeWalletIdV5R1, TestWallet, TestWalletFromV5 } from '../wrappers/wallet-v5-test';
import { CommonMessageInfoInternal } from 'ton-core/src/types/CommonMessageInfo';

let walletId = 0;

describe('Wallet V5 extensions auth', () => {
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
        console.log('EXTENSIONS TESTS: Total gas ' + ggc);
    });

    function createBody(actionsList: Cell) {
        const payload = beginCell()
            .storeUint(Opcodes.auth_signed_internal, 32)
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
        sender = deployer.getSender();

        const deployResult = await deployer.send({
            to: walletV5.address,
            value: toNano('0.05'),
            init: walletV5.init
        });

        // const deployResult = await walletV5.sendDeploy(sender, toNano('0.05'));

        expect(deployResult.transactions).toHaveTransaction({
            from: deployer.address,
            to: walletV5.address,
            deploy: true,
            success: true
        });

        walletId = await walletV5.getWalletId();

        seqno = 0;
    });

    it('Do a transfer form extension', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([new ActionAddExtension(sender.address!)]))
        });

        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);
        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actions = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        if (config.microscope)
            blockchain.verbosity = {
                ...blockchain.verbosity,
                blockchainLogs: true,
                vmLogs: 'vm_logs_gas',
                debugLogs: true,
                print: true
            };

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions
        });

        if (config.microscope)
            blockchain.verbosity = {
                ...blockchain.verbosity,
                blockchainLogs: false,
                vmLogs: 'none',
                debugLogs: false,
                print: false
            };

        expect(receipt.transactions.length).toEqual(3);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver,
            value: forwardValue
        });

        const fee = receipt.transactions[2].totalFees.coins;
        console.debug(
            'SINGLE INTERNAL TRANSFER FROM EXTENSION GAS USED:',
            (
                (receipt.transactions[1].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).gasUsed
        );

        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);
    });

    it('Do two transfers form extension and add other extension', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([new ActionAddExtension(sender.address!)]))
        });

        const testOtherExtension = Address.parse(
            'EQCNjd2CuSmxLpS5gUjyhRhVOsA1GaacsRPOBFV-WJRR_RmS'
        );

        const testReceiver1 = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue1 = toNano(0.001);

        const testReceiver2 = Address.parse('EQCgYDKqfTh7zVj9BQwOIPs4SuOhM7wnIjb6bdtM2AJf_Z9G');
        const forwardValue2 = toNano(0.0012);

        const receiver1BalanceBefore = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceBefore = (await blockchain.getContract(testReceiver2)).balance;

        const msg1 = createMsgInternal({ dest: testReceiver1, value: forwardValue1 });
        const msg2 = createMsgInternal({ dest: testReceiver2, value: forwardValue2 });

        const actions = packActionsList([
            new ActionAddExtension(testOtherExtension),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg1),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg2)
        ]);

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions
        });

        expect(receipt.transactions.length).toEqual(4);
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

        const fee1 = receipt.transactions[2].totalFees.coins;
        const fee2 = receipt.transactions[3].totalFees.coins;

        const receiver1BalanceAfter = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceAfter = (await blockchain.getContract(testReceiver2)).balance;
        expect(receiver1BalanceAfter).toEqual(receiver1BalanceBefore + forwardValue1 - fee1);
        expect(receiver2BalanceAfter).toEqual(receiver2BalanceBefore + forwardValue2 - fee2);

        const extensionsDict = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );

        expect(extensionsDict.size).toEqual(2);

        expect(extensionsDict.get(packAddress(sender.address!))).toEqual(
            -1n
        );
        expect(extensionsDict.get(packAddress(testOtherExtension))).toEqual(
            -1n
        );
    });

    it('Add and remove other extension form extension', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([new ActionAddExtension(sender.address!)]))
        });

        const otherExtension = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');

        const actions1 = packActionsList([new ActionAddExtension(otherExtension)]);
        const receipt1 = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions1
        });

        expect(receipt1.transactions.length).toEqual(2);
        accountForGas(receipt1.transactions);

        const extensionsDict1 = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );
        expect(extensionsDict1.size).toEqual(2);
        expect(extensionsDict1.get(packAddress(sender.address!))).toEqual(
            -1n
        );
        expect(extensionsDict1.get(packAddress(otherExtension))).toEqual(
            -1n
        );

        const actions2 = packActionsList([new ActionRemoveExtension(otherExtension)]);
        const receipt2 = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions2
        });

        expect(receipt2.transactions.length).toEqual(2);
        accountForGas(receipt2.transactions);

        const extensionsDict = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );
        expect(extensionsDict.size).toEqual(1);
        expect(extensionsDict.get(packAddress(sender.address!))).toEqual(
            -1n
        );
        expect(extensionsDict.get(packAddress(otherExtension))).toEqual(undefined);
    });

    it('Extension removes itself', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([new ActionAddExtension(sender.address!)]))
        });

        const actions = packActionsList([new ActionRemoveExtension(sender.address!)]);
        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions
        });

        expect(receipt.transactions.length).toEqual(2);
        accountForGas(receipt.transactions);

        const extensionsDict = Dictionary.loadDirect(
            Dictionary.Keys.BigUint(256),
            Dictionary.Values.BigInt(1),
            await walletV5.getExtensions()
        );
        expect(extensionsDict.size).toEqual(0);
        expect(extensionsDict.get(packAddress(sender.address!))).toEqual(undefined);
    });

    it('Extension must be in the dict to pass authorization', async () => {
        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);
        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actions = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg)
        ]);

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions
        });

        expect(receipt.transactions.length).toEqual(2);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).not.toHaveTransaction({
            from: walletV5.address,
            to: testReceiver,
            value: forwardValue
        });

        // Note that some random contract may have deposited funds with this prefix,
        // so we accept the funds silently instead of throwing an error (wallet v4 does the same).
        expect(
            (
                (receipt.transactions[1].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(0);

        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore);
    });

    it('Disallow signature auth and do a transfer from extension', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([
                new ActionAddExtension(sender.address!)
            ]))
        });

        const receipt0 = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: packActionsList([new ActionSetSignatureAuthAllowed(false)])
    it('Should throw if actions list contains send_raw_message without IGNORE_ERRORS flag', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([new ActionAddExtension(sender.address!)]))
        });

        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);
        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actions = packActionsList([new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg)]);

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions
        });

        expect(receipt.transactions.length).toEqual(3);
        accountForGas(receipt.transactions);

        expect(receipt.transactions).toHaveTransaction({

        expect(receipt.transactions).not.toHaveTransaction({
            from: walletV5.address,
            to: testReceiver,
            value: forwardValue
        });

        const fee = receipt.transactions[2].totalFees.coins;
        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);
    });

    it('Disallow signature auth; re-allow and self-delete by extension; do signed transfer', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([
                new ActionAddExtension(sender.address!)
            ]))
        });

         await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: packActionsList([
                new ActionSetSignatureAuthAllowed(false)
            ])
        });

        const isSignatureAuthAllowed = await walletV5.getIsSecretKeyAuthEnabled();
        expect(isSignatureAuthAllowed).toEqual(false);

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: packActionsList([
                new ActionSetSignatureAuthAllowed(true),
                new ActionRemoveExtension(sender.address!)
            ])
        });

        expect(receipt.transactions.length).toEqual(2);
        accountForGas(receipt.transactions);

        expect(
            (receipt.transactions[2].inMessage!.info as CommonMessageInfoInternal).bounced
        ).toBeTruthy();
        expect(
            (
                (receipt.transactions[1].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(0);

        const isSignatureAuthAllowed1 = await walletV5.getIsSecretKeyAuthEnabled();
        expect(isSignatureAuthAllowed1).toEqual(true);

        const contract_seqno = await walletV5.getSeqno();
        expect(contract_seqno).toEqual(seqno);

        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actionsList2 = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg)
        ]);

        const receipt2 = await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(actionsList2)
        });

        expect(receipt2.transactions.length).toEqual(3);
        accountForGas(receipt2.transactions);

        expect(receipt2.transactions).toHaveTransaction({
            from: walletV5.address,
            to: testReceiver,
            value: forwardValue
        });

        const fee = receipt2.transactions[2].totalFees.coins;
        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);
    });

    it('Add ext; disallow signature auth by ext; re-allow and self-delete by extension; do signed transfer', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([
                new ActionAddExtension(sender.address!)
            ]))
        });

        const isSignatureAuthAllowed = await walletV5.getIsSecretKeyAuthEnabled();
        expect(isSignatureAuthAllowed).toEqual(true);

        const receipt0 = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: packActionsList([
                new ActionSetSignatureAuthAllowed(false)
            ])
        });

        expect(receipt0.transactions.length).toEqual(2);
        accountForGas(receipt0.transactions);

        expect(
            (
                (receipt0.transactions[1].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(0);

        const isSignatureAuthAllowed0 = await walletV5.getIsSecretKeyAuthEnabled();
        expect(isSignatureAuthAllowed0).toEqual(false);

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: packActionsList([
                new ActionSetSignatureAuthAllowed(true),
                new ActionRemoveExtension(sender.address!)
            ])
        });

        expect(receipt.transactions.length).toEqual(2);
        accountForGas(receipt.transactions);

        ).toEqual(37);

        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceBefore).toEqual(receiverBalanceAfter);
    });

    it('Should throw and cancel all transfers if actions list contains send_raw_message without IGNORE_ERRORS flag', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([new ActionAddExtension(sender.address!)]))
        });

        const testReceiver1 = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const testReceiver2 = Address.parse('Ef8j2KMyfpO6GEmt168K2KFohbxRcmKAa0wLBVdFAyYwhAHs');
        const forwardValue = toNano(0.001);
        const receiver1BalanceBefore = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceBefore = (await blockchain.getContract(testReceiver2)).balance;

        const msg1 = createMsgInternal({ dest: testReceiver1, value: forwardValue });
        const msg2 = createMsgInternal({ dest: testReceiver2, value: forwardValue });

        const actions = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS, msg2),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg1)
        ]);

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions
        });

        expect(receipt.transactions.length).toEqual(3);

        expect(receipt.transactions).not.toHaveTransaction({
            from: walletV5.address,
            to: testReceiver1,
            value: forwardValue
        });
        expect(receipt.transactions).not.toHaveTransaction({
            from: walletV5.address,
            to: testReceiver2,
            value: forwardValue
        });

        expect(
            (receipt.transactions[2].inMessage!.info as CommonMessageInfoInternal).bounced
        ).toBeTruthy();
        expect(
            (
                (receipt.transactions[1].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(0);

        const isSignatureAuthAllowed1 = await walletV5.getIsSecretKeyAuthEnabled();
        expect(isSignatureAuthAllowed1).toEqual(true);

        const contract_seqno = await walletV5.getSeqno();
        expect(contract_seqno).toEqual(seqno);

        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const forwardValue = toNano(0.001);

        ).toEqual(37);

        const receiver1BalanceAfter = (await blockchain.getContract(testReceiver1)).balance;
        const receiver2BalanceAfter = (await blockchain.getContract(testReceiver2)).balance;
        expect(receiver1BalanceBefore).toEqual(receiver1BalanceAfter);
        expect(receiver2BalanceBefore).toEqual(receiver2BalanceAfter);
    });

    it('Should throw and cancel all extended actions if actions list contains send_raw_message without IGNORE_ERRORS flag', async () => {
        await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(packActionsList([new ActionAddExtension(sender.address!)]))
        });

        const extensionsListBefore = await walletV5.getExtensionsArray();
        expect(extensionsListBefore.length).toEqual(1);

        const testReceiver = Address.parse('EQAvDfWFG0oYX19jwNDNBBL1rKNT9XfaGP9HyTb5nb2Eml6y');
        const newExtensionAddress = Address.parse(
            'Ef8j2KMyfpO6GEmt168K2KFohbxRcmKAa0wLBVdFAyYwhAHs'
        );
        const forwardValue = toNano(0.001);
        const receiverBalanceBefore = (await blockchain.getContract(testReceiver)).balance;

        const msg = createMsgInternal({ dest: testReceiver, value: forwardValue });

        const actionsList2 = packActionsList([
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg)
        ]);

        const receipt2 = await walletV5.sendInternalSignedMessage(sender, {
            value: toNano(0.1),
            body: createBody(actionsList2)
        });

        expect(receipt2.transactions.length).toEqual(3);
        accountForGas(receipt2.transactions);

        expect(receipt2.transactions).toHaveTransaction({
        const actions = packActionsList([
            new ActionAddExtension(newExtensionAddress),
            new ActionSendMsg(SendMode.PAY_GAS_SEPARATELY, msg)
        ]);

        const receipt = await walletV5.sendInternalMessageFromExtension(sender, {
            value: toNano('0.1'),
            body: actions
        });

        expect(receipt.transactions.length).toEqual(3);

        expect(receipt.transactions).not.toHaveTransaction({
            from: walletV5.address,
            to: testReceiver,
            value: forwardValue
        });

        const fee = receipt2.transactions[2].totalFees.coins;
        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceAfter).toEqual(receiverBalanceBefore + forwardValue - fee);
        expect(
            (receipt.transactions[2].inMessage!.info as CommonMessageInfoInternal).bounced
        ).toBeTruthy();
        expect(
            (
                (receipt.transactions[1].description as TransactionDescriptionGeneric)
                    .computePhase as TransactionComputeVm
            ).exitCode
        ).toEqual(37);

        const receiverBalanceAfter = (await blockchain.getContract(testReceiver)).balance;
        expect(receiverBalanceBefore).toEqual(receiverBalanceAfter);

        const extensionListAfter = await walletV5.getExtensionsArray();
        expect(extensionListAfter.length).toEqual(1);
        expect(extensionListAfter[0].equals(extensionsListBefore[0])).toBeTruthy();
    });
});
