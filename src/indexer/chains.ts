import type { Address } from 'viem'
import { CHAINLINK_ETH_QUOTED_FEEDS, CHAINLINK_FEEDS } from '../sources/chainlink/feeds'
import { WRAPPED_NATIVE } from '../sources/onchain/tokens'
import type { DexSource, IndexerChainConfig } from './config'

/**
 * Milestone 3 chains. Every source carries a `citation`: official docs or the
 * project's GitHub where one lists the address; otherwise the verified source
 * on Sourcify (named "Sourcify: <contract>"). `fromBlock` is the first block
 * with code at the address, found by bisection. Swap coverage per chain is in
 * docs/indexer/README.md.
 */

const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
const BALANCER_V2_VAULT: Address = '0xBA12222222228d8Ba445958a75a0704d566BF2C8'
const BALANCER_V3_VAULT: Address = '0xbA1333333333a1BA1108E8412f11850A5C319bA9'
const SOLIDLY_V3: Address = '0x70Fe4a44EA505cFa3A57b95cF2862D4fd5F0f687'

const UNISWAP_V2 = 'https://developers.uniswap.org/llms.mdx/docs/protocols/v2/deployments'
const UNISWAP_V3 = 'https://developers.uniswap.org/llms.mdx/docs/protocols/v3/deployments'
const UNISWAP_V4 = 'https://developers.uniswap.org/llms.mdx/docs/protocols/v4/deployments'
const SUSHI_V3 = 'https://raw.githubusercontent.com/sushi-labs/sushi/master/src/evm/config/features/sushiswap-v3.ts'
const BALANCER = 'https://github.com/balancer/balancer-deployments (addresses/<chain>.json)'
const SOLIDLY = 'https://docs.solidly.com/resources/contract-addresses.html'
const CURVE =
  'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(id); https://github.com/curvefi/curve-core'
const VELODROME_CL = 'https://github.com/velodrome-finance/slipstream'
const AERODROME_CL = 'https://github.com/aerodrome-finance/slipstream'

const v2 = (id: string, address: Address, fromBlock: number, citation: string): DexSource => ({
  id,
  kind: 'uniswap-v2',
  address,
  fromBlock,
  citation
})
const v3 = (id: string, address: Address, fromBlock: number, citation: string, algebra = false): DexSource => ({
  id,
  kind: 'uniswap-v3',
  address,
  fromBlock,
  citation,
  ...(algebra ? { v3State: 'globalState' as const } : {})
})
const v4 = (address: Address, stateView: Address, fromBlock: number): DexSource => ({
  id: 'uniswap-v4',
  kind: 'uniswap-v4',
  address,
  stateView,
  fromBlock,
  citation: UNISWAP_V4
})
const balancerV2 = (id: string, address: Address, fromBlock: number, citation = BALANCER): DexSource => ({
  id,
  kind: 'balancer-v2',
  address,
  fromBlock,
  citation
})
const balancerV3 = (id: string, fromBlock: number, citation = BALANCER): DexSource => ({
  id,
  kind: 'balancer-v3',
  address: BALANCER_V3_VAULT,
  fromBlock,
  citation
})

interface CurveIds {
  /** AddressProvider id -> [address, first block]. 0/5 are registries, 3 metapool factory, 6 twocrypto, 11-13 ng factories. */
  [id: number]: [Address, number]
}

const CURVE_KINDS: Record<number, { name: string; variant: 'stable' | 'crypto'; registry?: boolean }> = {
  0: { name: 'stable-registry', variant: 'stable', registry: true },
  3: { name: 'metapool-factory', variant: 'stable' },
  5: { name: 'crypto-registry', variant: 'crypto', registry: true },
  6: { name: 'twocrypto-factory', variant: 'crypto' },
  11: { name: 'tricrypto-ng', variant: 'crypto' },
  12: { name: 'stableswap-ng', variant: 'stable' },
  13: { name: 'twocrypto-ng', variant: 'crypto' }
}

function curve(ids: CurveIds): DexSource[] {
  return Object.entries(ids).map(([id, [address, fromBlock]]) => {
    const kind = CURVE_KINDS[Number(id)]
    return {
      id: `curve-${kind.name}`,
      kind: 'curve',
      address,
      fromBlock,
      curveVariant: kind.variant,
      ...(kind.registry ? { curveRegistry: true } : {}),
      citation: CURVE
    }
  })
}

function chain(
  chainId: number,
  sources: DexSource[],
  options: {
    multicall3Block: number
    firstServedBlock?: number
    bridged?: IndexerChainConfig['bridged']
    lazyDiscovery?: boolean
  }
): IndexerChainConfig {
  return {
    chainId,
    wrappedNative: WRAPPED_NATIVE[chainId] as Address,
    multicall: [
      { version: 3, address: MULTICALL3, block: options.multicall3Block },
      // Before Multicall3 existed on the chain: run its creation code inside eth_call.
      { version: 0, address: '0x0000000000000000000000000000000000000000', block: 0 }
    ],
    sources,
    usdFeeds: CHAINLINK_FEEDS[chainId] ?? {},
    ethFeeds: CHAINLINK_ETH_QUOTED_FEEDS[chainId] ?? {},
    ...(options.bridged ? { bridged: options.bridged } : {}),
    ...(options.firstServedBlock ? { firstServedBlock: options.firstServedBlock } : {}),
    ...(options.lazyDiscovery ? { lazyDiscovery: true } : {})
  }
}

const M = {
  WETH: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  USDC: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  DAI: '0x6b175474e89094c44da98b954eedeac495271d0f',
  WBTC: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'
} as const satisfies Record<string, Address>

/** 2023-07-06 00:00 UTC: Multichain's bridge was drained; its bridged tokens no longer track mainnet. */
const MULTICHAIN_FAILED = Date.UTC(2023, 6, 6) / 1000

export const OTHER_CHAINS: Record<number, IndexerChainConfig> = {
  10: chain(
    10,
    [
      v2('uniswap-v2', '0x0c3c1c532F1e39EdF36BE9Fe0bE1410313E074Bf', 112_197_986, UNISWAP_V2),
      v3('uniswap-v3', '0x1F98431c8aD98523631AE4a59f267346ea31F984', 105_235_063, UNISWAP_V3),
      v4('0x9a13f98cb987694c9f086b1f5eb990eea8264ec3', '0xc18a3169788f4f75a170290584eca6395c75ecdb', 130_947_675),
      v2(
        'velodrome-v2',
        '0xF1046053aa5682b4F9a81b5481394DA16BE5FF5a',
        105_896_804,
        'https://github.com/velodrome-finance/contracts'
      ),
      v3('velodrome-cl', '0xCc0bDDB707055e04e497aB22a59c2aF4391cd12F', 121_501_661, VELODROME_CL),
      v3('velodrome-cl-gauges-v2', '0xe13Dd1fbA721Aa81a1826D9523AC9BC7d260c879', 150_584_109, VELODROME_CL),
      v3('velodrome-cl-2025', '0xfeAB42d90055db3a0616249F76B6002d72266778', 158_477_245, 'Sourcify: CLFactory'),
      v3('sushiswap-v3', '0x9c6522117e2ed1fE5bdb72bb0eD5E3f2bdE7DBe0', 105_235_063, SUSHI_V3),
      v3('solidly-v3', SOLIDLY_V3, 115_235_066, SOLIDLY),
      balancerV2('balancer-v2', BALANCER_V2_VAULT, 105_235_063),
      balancerV3('balancer-v3', 133_969_439),
      ...curve({
        0: ['0xC5cfaDA84E902aD92DD40194f0883ad49639b023', 105_235_063],
        3: ['0x2db0E83599a91b508Ac268a6197b8B14F5e72840', 105_235_063],
        5: ['0x7DA64233Fefb352f8F501B357c018158ED8aA455', 105_235_063],
        11: ['0xc6C09471Ee39C7E30a067952FcC89c8922f9Ab53', 114_861_617],
        12: ['0x5eeE3091f747E60a045a2E715a4c71e600e31F6E', 111_100_074],
        13: ['0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F', 113_979_097]
      })
    ],
    {
      multicall3Block: 105_235_063,
      // The RPC does not serve pre-Bedrock (legacy) Optimism history.
      firstServedBlock: 105_235_063,
      bridged: [
        { token: '0x4200000000000000000000000000000000000006', mainnetToken: M.WETH },
        { token: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', mainnetToken: M.USDC }
      ]
    }
  ),
  8453: chain(
    8453,
    [
      v2('uniswap-v2', '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6', 6_601_915, UNISWAP_V2),
      v3('uniswap-v3', '0x33128a8fC17869897dcE68Ed026d694621f6FDfD', 1_371_680, UNISWAP_V3),
      v4('0x498581ff718922c3f8e6a244956af099b2652b2b', '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71', 25_350_988),
      v2(
        'aerodrome-v2',
        '0x420DD381b31aEf6683db6B902084cB0FFECe40Da',
        3_200_559,
        'https://github.com/aerodrome-finance/contracts'
      ),
      v3('aerodrome-cl', '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A', 13_843_704, AERODROME_CL),
      v3('aerodrome-cl-gauge-caps', '0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a', 36_953_918, AERODROME_CL),
      v3('aerodrome-cl-gauges-v3', '0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef', 44_394_724, AERODROME_CL),
      v3('aerodrome-cl-2025', '0x9cB220581b91B0c83223012fE69688B92aD07A76', 52_881_649, 'Sourcify: CLFactory'),
      v3('sushiswap-v3', '0xc35DADB65012eC5796536bD9864eD8773aBc74C4', 1_759_510, SUSHI_V3),
      v3('solidly-v3', SOLIDLY_V3, 9_672_728, SOLIDLY),
      balancerV2('balancer-v2', BALANCER_V2_VAULT, 1_196_036),
      balancerV3('balancer-v3', 25_343_854),
      ...curve({
        3: ['0x3093f9B57A428F3EB6285a589cb35bEA6e78c336', 2_688_400],
        6: ['0x5EF72230578b3e399E6C6F4F6360edF95e83BBfd', 2_368_721],
        11: ['0xA5961898870943c68037F6848d2D866Ed2016bcB', 2_389_140],
        12: ['0xd2002373543Ce3527023C75e7518C274A51ce712', 5_510_440],
        13: ['0xc9Fe0C63Af9A39402e8a5514f9c43Af0322b665F', 8_385_770]
      })
    ],
    {
      multicall3Block: 5_022,
      bridged: [
        { token: '0x4200000000000000000000000000000000000006', mainnetToken: M.WETH },
        { token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', mainnetToken: M.USDC }
      ]
    }
  ),
  42161: chain(
    42161,
    [
      v2('uniswap-v2', '0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9', 150_442_611, UNISWAP_V2),
      v3('uniswap-v3', '0x1F98431c8aD98523631AE4a59f267346ea31F984', 22_207_817, UNISWAP_V3),
      v4('0x360e68faccca8ca495c1b759fd9eee466db9fb32', '0x76fd297e2d437cd7f76d50f01afe6160f86e9990', 297_842_872),
      v2(
        'camelot-v2',
        '0x6EcCab422D763aC031210895C81787E87B43A652',
        35_061_163,
        'https://docs.camelot.exchange/contracts/arbitrum/one-mainnet'
      ),
      v3(
        'camelot-v3',
        '0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B',
        101_163_738,
        'https://docs.camelot.exchange/contracts/arbitrum/one-mainnet',
        true
      ),
      v2(
        'sushiswap-v2',
        '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
        22_207_817,
        'Sourcify: UniswapV2Factory (SushiSwap)'
      ),
      v3('sushiswap-v3', '0x1af415a1EBA07a4986a52B6f2e7dE7003D82231e', 75_998_697, SUSHI_V3),
      v3('slipstream-cl', '0x88a60eE77392577C355c0AcB2A8D476D5A4Ec03A', 516_796_567, 'Sourcify: CLFactory'),
      v3('solidly-v3', SOLIDLY_V3, 173_576_190, SOLIDLY),
      balancerV2('balancer-v2', BALANCER_V2_VAULT, 22_207_817),
      balancerV3('balancer-v3', 297_810_187),
      ...curve({
        0: ['0x445FE580eF8d70FF569aB36e80c647af338db351', 22_207_817],
        3: ['0xb17b674D9c5CB2e441F8e196a2f048A81355d031', 22_207_817],
        5: ['0x0E9fBb167DF83EdE3240D6a5fa5d40c6C6851e15', 22_207_817],
        11: ['0xbC0797015fcFc47d9C1856639CaE50D0e69FbEE8', 99_388_873],
        12: ['0x9AF14D26075f142eb3F292D5065EB3faa646167b', 142_266_044],
        13: ['0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F', 163_780_767]
      })
    ],
    {
      multicall3Block: 22_207_817,
      // The RPC does not serve Arbitrum Classic (pre-Nitro) history.
      firstServedBlock: 22_207_817,
      bridged: [
        { token: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', mainnetToken: M.WETH },
        { token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', mainnetToken: M.USDC },
        { token: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', mainnetToken: M.USDC }
      ]
    }
  ),
  137: chain(
    137,
    [
      v2('uniswap-v2', '0x9e5A52f57b3038F1B8EeE45F28b3C1967e22799C', 49_948_178, UNISWAP_V2),
      v3('uniswap-v3', '0x1F98431c8aD98523631AE4a59f267346ea31F984', 22_757_547, UNISWAP_V3),
      v4('0x67366782805870060151383f4bbff9dab53e5cd6', '0x5ea1bd7974c8a611cbab0bdcafcb1d9cc9b3ba5a', 66_980_384),
      v2(
        'quickswap-v2',
        '0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32',
        4_931_780,
        'https://docs.quickswap.exchange/overview/contracts-and-addresses'
      ),
      v3(
        'quickswap-v3',
        '0x411b0fAcC3489691f28ad58c47006AF5E3Ab3A28',
        32_610_688,
        'https://docs.quickswap.exchange/overview/contracts-and-addresses',
        true
      ),
      v2(
        'sushiswap-v2',
        '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
        11_333_218,
        'Sourcify: SushiSwapFactory.sol:UniswapV2Factory'
      ),
      v3('sushiswap-v3', '0x917933899c6a5F8E37F31E19f92CdBFF7e8FF0e2', 41_024_971, SUSHI_V3),
      balancerV2('balancer-v2', BALANCER_V2_VAULT, 15_832_990),
      ...curve({
        0: ['0x094d12e5b541784701FD8d65F11fc0598FBC6332', 13_991_825],
        3: ['0x722272D36ef0Da72FF51c5A65Db7b870E2e8D4ee', 19_613_852],
        5: ['0x47bB542B9dE58b970bA50c9dae444DDB4c16751a', 23_556_360],
        6: ['0xE5De15A9C9bBedb4F5EC13B131E61245f2983A69', 26_192_231],
        11: ['0xC1b393EfEF38140662b91441C6710Aa704973228', 52_353_686],
        12: ['0x1764ee18e8B3ccA4787249Ceb249356192594585', 48_941_139],
        13: ['0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F', 51_563_231]
      })
    ],
    {
      multicall3Block: 25_770_160,
      bridged: [
        { token: '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619', mainnetToken: M.WETH },
        { token: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174', mainnetToken: M.USDC },
        { token: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', mainnetToken: M.USDC }
      ]
    }
  ),
  250: chain(
    250,
    [
      v2(
        'spookyswap',
        '0x152eE697f2E276fA89E96742e9bB9aB1F2E61bE3',
        3_795_376,
        'Secondary: RugDoc SpookySwap contract list; unverified on Sourcify, docs.spooky.fi returned 402'
      ),
      v2(
        'equalizer',
        '0xc6366EFD0AF1d09171fe0EBF32c7943BB310832a',
        50_434_430,
        'https://docs.equalizer.exchange/equal-fantom/contracts/'
      ),
      v2(
        'sushiswap-v2',
        '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
        2_457_879,
        'Same address as the Sourcify-verified SushiSwap V2 factory on Polygon/Gnosis/Arbitrum; unverified on Fantom'
      ),
      v2('wigoswap', '0xC831A5cBfb4aC2Da5ed5B194385DFD9bF5bFcBa7', 28_898_932, 'Sourcify: WigoswapFactory'),
      balancerV2(
        'beethoven-x',
        '0x20dd72Ed959b6147912C2e529F0a0C651c33c9ce',
        16_896_080,
        'https://docs.beets.fi/technicals/deployments'
      ),
      ...curve({
        0: ['0x0f854EA9F38ceA4B1c2FC79047E9D0134419D5d6', 5_655_918],
        3: ['0x686d67265703D1f124c45E33d47d794c566889Ba', 17_079_116],
        5: ['0x4fb93D7d320E8A263F22f62C2059dFC2A8bCbC4c', 27_552_509],
        11: ['0x9AF14D26075f142eb3F292D5065EB3faa646167b', 74_245_050],
        12: ['0xe61Fb97Ef6eBFBa12B36Ffd7be785c1F5A2DE66b', 69_676_770],
        13: ['0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F', 73_197_992]
      })
    ],
    {
      multicall3Block: 33_001_987,
      // No Chainlink feed list for Fantom in the service: the Multichain-bridged majors carry mainnet prices
      // until Multichain's bridge was drained on 2023-07-06; after that they depegged from their mainnet
      // counterparts and stop being anchors (MULTICHAIN_FAILED).
      bridged: [
        { token: '0x04068da6c83afcfa0e13ba15a6696662335d5b75', mainnetToken: M.USDC, until: MULTICHAIN_FAILED },
        { token: '0x049d68029688eabf473097a2fc38ef61633a3c7a', mainnetToken: M.USDT, until: MULTICHAIN_FAILED },
        { token: '0x8d11ec38a3eb5e956b052f67da8bdc9bef8abf3e', mainnetToken: M.DAI, until: MULTICHAIN_FAILED },
        { token: '0x74b23882a30290451a17c44f4f05243b6b58c76d', mainnetToken: M.WETH, until: MULTICHAIN_FAILED },
        { token: '0x321162cd933e2be498cd2267a90534a804051b11', mainnetToken: M.WBTC, until: MULTICHAIN_FAILED }
      ]
    }
  ),
  146: chain(
    146,
    [
      v3(
        'shadow-cl',
        '0xcD2d0637c94fe77C2896BbCBB174cefFb08DE6d7',
        1_705_781,
        'https://docs.shadow.so/pages/contract-addresses (ShadowV3Factory)'
      ),
      v2(
        'shadow-legacy',
        '0x2dA25E7446A70D7be65fd4c053948BEcAA6374c8',
        4_028_276,
        'https://docs.shadow.so/pages/contract-addresses (PairFactory)'
      ),
      v2(
        'equalizer',
        '0xDDD9845Ba0D8f38d3045f804f67A1a8B9A528FcC',
        258_140,
        'https://docs.equalizer.exchange/equal-sonic/contracts/'
      ),
      v3(
        'equalizer-v3',
        '0x7Ca1dCCFB4f49564b8f13E18a67747fd428F1C40',
        548_413,
        'https://docs.equalizer.exchange/equal-sonic/contracts/'
      ),
      balancerV2('beets-v2', BALANCER_V2_VAULT, 368_312, 'https://docs.beets.fi/technicals/deployments'),
      balancerV3('beets-v3', 368_135, 'https://docs.beets.fi/technicals/deployments')
    ],
    {
      multicall3Block: 60,
      bridged: [
        { token: '0x50c42deacd8fc9773493ed674b675be577f2634b', mainnetToken: M.WETH },
        { token: '0x29219dd400f2bf60e5a23d13be72b486d4038894', mainnetToken: M.USDC }
      ]
    }
  ),
  100: chain(
    100,
    [
      v2(
        'honeyswap',
        '0xA818b4F111Ccac7AA31D0BCc0806d64F2E0737D7',
        11_813_493,
        'Sourcify: UniswapV2Factory (Honeyswap)'
      ),
      v2('swapr-v2', '0x5D48C95AdfFD4B40c1AAADc4e08fc44117E02179', 14_913_783, 'Sourcify: DXswapFactory'),
      v3('swapr-v3', '0xA0864cCA6E114013AB0e27cbd5B6f4c8947da766', 30_096_645, 'Sourcify: AlgebraFactory', true),
      v2(
        'sushiswap-v2',
        '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
        14_735_904,
        'Sourcify: SushiSwapFactory.sol:UniswapV2Factory'
      ),
      v3('sushiswap-v3', '0xf78031CBCA409F2FB6876BDFDBc1b2df24cF9bEf', 27_232_871, SUSHI_V3),
      balancerV2('balancer-v2', BALANCER_V2_VAULT, 24_821_598),
      balancerV3('balancer-v3', 37_360_338),
      ...curve({
        0: ['0x55E91365697EB8032F98290601847296eC847210', 20_754_886],
        3: ['0xD19Baeadc667Cf2015e395f2B08668Ef120f41F5', 21_364_050],
        5: ['0x8A4694401bE8F8FCCbC542a3219aF1591f87CE17', 23_334_728],
        11: ['0xb47988aD49DCE8D909c6f9Cf7B26caF04e1445c8', 31_957_609],
        12: ['0xbC0797015fcFc47d9C1856639CaE50D0e69FbEE8', 30_507_777],
        13: ['0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F', 31_618_034]
      })
    ],
    {
      multicall3Block: 21_022_491,
      bridged: [
        { token: '0xe91d153e0b41518a2ce8dd3d7944fa863463a97d', mainnetToken: M.DAI },
        { token: '0xddafbb505ad214d7b80b1f830fccc89b60fb7a83', mainnetToken: M.USDC },
        { token: '0x6a023ccd1ff6f2045c3309768ead9e68f978f6e1', mainnetToken: M.WETH }
      ]
    }
  ),
  80094: chain(
    80094,
    [
      v2(
        'kodiak-v2',
        '0x5e705e184d233ff2a7cb1553793464a9d0c3028f',
        12_242,
        'https://documentation.kodiak.finance/overview/kodiak-contracts.md'
      ),
      v3(
        'kodiak-v3',
        '0xD84CBf0B02636E7f53dB9E5e45A616E05d710990',
        12_314,
        'https://documentation.kodiak.finance/overview/kodiak-contracts.md'
      ),
      balancerV2(
        'bex',
        '0x4Be03f781C497A489E3cB0287833452cA9B9E80B',
        9_384,
        'https://docs.berachain.com/build/bex/deployed-contracts.md'
      )
    ],
    {
      multicall3Block: 0,
      // No Chainlink feed list for Berachain in the service.
      bridged: [
        { token: '0x2f6f07cdcf3588944bf4c42ac74ff24bf56e7590', mainnetToken: M.WETH },
        { token: '0x549943e04f40284185054145c6e4e9568c1d3241', mainnetToken: M.USDC },
        { token: '0x0555e30da8f98308edb960aa94c0db47230d2b9c', mainnetToken: M.WBTC },
        { token: '0x779ded0c9e1022225f8e0630b35a9b54be713736', mainnetToken: M.USDT }
      ]
    }
  ),
  747474: chain(
    747474,
    [
      v2(
        'katana-swap-v2',
        '0x72D111b4d6f31B38919ae39779f570b747d6Acd9',
        1_857_623,
        'https://docs.katana.network/katana/technical-reference/contract-addresses/'
      ),
      v3(
        'katana-swap-v3',
        '0x203e8740894c8955cB8950759876d7E7E45E04c1',
        1_858_972,
        'https://docs.katana.network/katana/technical-reference/contract-addresses/'
      )
    ],
    {
      multicall3Block: 0,
      // The RPC's log index starts around block 40.39M (2026-08-19): earlier pools are registered from swaps.
      lazyDiscovery: true,
      bridged: [
        { token: '0xee7d8bcfb72bc1880d0cf19822eb0a2e6577ab62', mainnetToken: M.WETH },
        { token: '0x203a662b0bd271a6ed5a60edfbd04bfce608fd36', mainnetToken: M.USDC }
      ]
    }
  ),
  4663: chain(
    4663,
    [
      v2('uniswap-v2', '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f', 8_928, UNISWAP_V2),
      v3(
        'uniswap-v3',
        '0x1f7D7550B1B028F7571E69a784071f0205FD2EFa',
        8_930,
        'Sourcify: UniswapV3Factory (listed on the Uniswap v3 index; per-chain page 404)'
      ),
      v4('0x8366a39cc670b4001a1121b8f6a443a643e40951', '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b', 9_070),
      v3('slipstream-cl-a', '0xC63D7338C178e805C544B8F897066bD3bbcBE136', 0, 'Sourcify: CLFactory'),
      v3('slipstream-cl-b', '0x1aC9DB4a2608BA45d6127b1737949b51Bb54B7F3', 0, 'Sourcify: CLFactory'),
      v3('ramses-v3', '0xe0C4CEB92D08ca985bB70Fe0a22FeB121a9854A8', 0, 'Sourcify: RamsesV3Factory'),
      v2(
        'kodiak-v2',
        '0x29d8ac87c03f61c90ebc179abc75c20bbe54c594',
        78_086_101,
        'https://documentation.kodiak.finance/overview/kodiak-contracts.md'
      ),
      v3(
        'kodiak-v3',
        '0x4d41822c1804fff5c038e4905cfd1044121e0e85',
        78_086_248,
        'https://documentation.kodiak.finance/overview/kodiak-contracts.md'
      )
    ],
    {
      multicall3Block: 0,
      bridged: [
        { token: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', mainnetToken: M.WETH },
        { token: '0x80e0e24718dbfcad49ecaa6f1e6c89a190586ca8', mainnetToken: M.USDC }
      ]
    }
  )
}
