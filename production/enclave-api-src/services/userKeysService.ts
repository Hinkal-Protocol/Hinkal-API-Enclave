import { generateHashFromSeedPhrases, isValidTronAddress, WalletManager } from '@hinkal/common';
import { evmHexToTronBase58Address } from '@hinkal/common/functions/utils/tron.utils';
import { getAddress, isAddress } from 'ethers';
import { MONGO_DUPLICATE_KEY_ERROR } from '../constants';
import { UserKeysModel } from '../models/UserKeysSchema';
import { cryptoHelper } from '../crypto';
import { assertString } from '../utils/queryGuards';
import { sealDocument, toRecord, verifyRawDoc } from '../utils/documentSigning';

const USER_KEYS_INTEGRITY_LABEL = 'user-keys';

// EVM auth is case-insensitive, so the store key must be canonical. Tron sessions only authenticate the base58 form,
// so 41-prefixed hex collapses onto it. Solana is case-sensitive: leave untouched.
const canonicalAddressKey = (address: string): string => {
  if (isAddress(address)) return getAddress(address);
  if (isValidTronAddress(address)) return evmHexToTronBase58Address(address);
  return address;
};

class UserKeysService {
  public async findByEthereumAddress(ethereumAddress: string) {
    const query = { ethereumAddress: canonicalAddressKey(assertString(ethereumAddress, 'ethereumAddress')) };
    const record = await UserKeysModel.findOne(query).lean();
    if (!record) return null;
    const verified = await verifyRawDoc(toRecord(record), USER_KEYS_INTEGRITY_LABEL, query);
    if (!verified) return null;
    const decrypted = await cryptoHelper.decrypt(Buffer.from(verified.encryptedSignature as string, 'base64'));
    return decrypted.toString('utf8');
  }

  public async createAndStorePrivateKey(ethereumAddress: string) {
    const mnemonic = new WalletManager().generateMnemonic();
    const mnemonicPhrase = mnemonic.join(' ');
    const signature = generateHashFromSeedPhrases(mnemonic);
    const [encryptedMnemonic, encryptedSignature] = await Promise.all([
      cryptoHelper.encrypt(Buffer.from(mnemonicPhrase, 'utf8')),
      cryptoHelper.encrypt(Buffer.from(signature, 'utf8')),
    ]);

    const sealed = await sealDocument({
      ethereumAddress: canonicalAddressKey(ethereumAddress),
      encryptedMnemonic: encryptedMnemonic.toString('base64'),
      encryptedSignature: encryptedSignature.toString('base64'),
    });
    await UserKeysModel.create(sealed);

    return signature;
  }

  public async findOrCreatePrivateKey(ethereumAddress: string) {
    const existing = await this.findByEthereumAddress(ethereumAddress);
    if (existing) return existing;

    try {
      return await this.createAndStorePrivateKey(ethereumAddress);
    } catch (err: unknown) {
      if ((err as { code?: number })?.code !== MONGO_DUPLICATE_KEY_ERROR) throw err;

      // It is possible that other request created the key after we checked for it, so we need to check again before throwing the error.
      const createdByOtherRequest = await this.findByEthereumAddress(ethereumAddress);
      if (!createdByOtherRequest) throw err;
      return createdByOtherRequest;
    }
  }
}

export const userKeysService = new UserKeysService();
