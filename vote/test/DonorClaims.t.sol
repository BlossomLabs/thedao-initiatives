// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {DonorClaims, ISanctionsOracle} from "../contracts/DonorClaims.sol";
import {NoReturnToken} from "./helpers/NoReturnToken.sol";

contract TestToken is ERC20 {
    constructor(string memory symbol) ERC20(symbol, symbol) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract TestSanctionsOracle {
    mapping(address => bool) public isSanctioned;

    function list(address account) external {
        isSanctioned[account] = true;
    }
}

contract DonorClaimsTest is Test {
    event TreeAdded(uint256 indexed id, address indexed safe, address indexed token, bytes32 root, string label);
    event RootSet(uint256 indexed id, bytes32 root);
    event Claimed(uint256 indexed id, uint256 index, address indexed account, address to, uint256 amount, bool byAdmin);

    DonorClaims donorClaims;
    TestSanctionsOracle oracle;
    TestToken tokenA;
    TestToken tokenB;
    NoReturnToken usdt;

    uint64 constant INITIAL_DEADLINE = 42 days;
    address recipient = makeAddr("sweep recipient");
    address admin = makeAddr("admin");
    address pauser = makeAddr("pauser");
    address pauser2 = makeAddr("pauser2");
    address safe = makeAddr("safe");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address dave = makeAddr("dave");

    // Tree 0: tokenA, leaves (0, alice, 10e18) and (1, bob, 20e18).
    // Tree 1: tokenB, one leaf (0, alice, 5e18).
    // Tree 2: usdt, one leaf (0, bob, 7e6).
    bytes32 a0;
    bytes32 a1;

    function setUp() public {
        address[] memory pausers = new address[](2);
        pausers[0] = pauser;
        pausers[1] = pauser2;
        donorClaims = new DonorClaims(admin, pausers, recipient, INITIAL_DEADLINE);
        oracle = TestSanctionsOracle(address(donorClaims.SANCTIONS_ORACLE()));
        vm.etch(address(oracle), type(TestSanctionsOracle).runtimeCode);
        tokenA = new TestToken("A");
        tokenB = new TestToken("B");
        usdt = new NoReturnToken();
        tokenA.mint(safe, 100e18);
        tokenB.mint(safe, 100e18);
        usdt.mint(safe, 100e6);
        vm.startPrank(safe);
        tokenA.approve(address(donorClaims), 30e18);
        tokenB.approve(address(donorClaims), 5e18);
        usdt.approve(address(donorClaims), 7e6);
        vm.stopPrank();

        a0 = _leaf(0, alice, 10e18);
        a1 = _leaf(1, bob, 20e18);
        vm.startPrank(admin);
        donorClaims.addTree(safe, address(tokenA), _pair(a0, a1), "init-a");
        donorClaims.addTree(safe, address(tokenB), _leaf(0, alice, 5e18), "init-b");
        donorClaims.addTree(safe, address(usdt), _leaf(0, bob, 7e6), "init-usdt");
        vm.stopPrank();
    }

    // --- helpers ---

    function _leaf(uint256 index, address account, uint256 amount) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
    }

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function _proof(bytes32 sibling) internal pure returns (bytes32[] memory p) {
        p = new bytes32[](1);
        p[0] = sibling;
    }

    function _none() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](0);
    }

    // --- claim ---

    function test_claim_paysAccountFromSafe() public {
        vm.expectEmit(address(donorClaims));
        emit Claimed(0, 0, alice, alice, 10e18, false);
        vm.prank(alice);
        donorClaims.claim(0, 0, 10e18, _proof(a1));

        assertEq(tokenA.balanceOf(alice), 10e18);
        assertEq(tokenA.balanceOf(safe), 90e18);
        assertEq(tokenA.allowance(safe, address(donorClaims)), 20e18);
        assertTrue(donorClaims.isClaimed(0, 0));
        assertFalse(donorClaims.isClaimed(0, 1));
    }

    function test_claimRejectsRecipientListedAfterTreeRegistration() public {
        oracle.list(alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(DonorClaims.SanctionedRecipient.selector, alice));
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        assertFalse(donorClaims.isClaimed(0, 0));
        assertEq(tokenA.allowance(safe, address(donorClaims)), 30e18);
    }

    function test_claimRevertsWhenOracleUnavailable() public {
        vm.etch(address(oracle), hex"");
        vm.prank(alice);
        vm.expectRevert();
        donorClaims.claim(1, 0, 5e18, _none());
        assertFalse(donorClaims.isClaimed(1, 0));
        assertEq(tokenB.balanceOf(alice), 0);
    }

    function test_claim_singleLeafTree() public {
        vm.prank(alice);
        donorClaims.claim(1, 0, 5e18, _none());
        assertEq(tokenB.balanceOf(alice), 5e18);
    }

    function test_claim_revertsWrongSender() public {
        vm.prank(bob);
        vm.expectRevert(DonorClaims.InvalidProof.selector);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
    }

    function test_claim_revertsWrongAmount() public {
        vm.prank(alice);
        vm.expectRevert(DonorClaims.InvalidProof.selector);
        donorClaims.claim(0, 0, 11e18, _proof(a1));
    }

    function test_claim_revertsBadProof() public {
        vm.prank(alice);
        vm.expectRevert(DonorClaims.InvalidProof.selector);
        donorClaims.claim(0, 0, 10e18, _proof(bytes32(uint256(1))));
    }

    function test_claim_revertsTwice() public {
        vm.startPrank(alice);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        vm.expectRevert(DonorClaims.AlreadyClaimed.selector);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        vm.stopPrank();
    }

    // Leaves at 256 (word 1, bit 0) and 1000 (word 3, bit 232): past one word of flags.
    function _bigTree() internal returns (uint256 id, bytes32 l256, bytes32 l1000) {
        l256 = _leaf(256, alice, 1e18);
        l1000 = _leaf(1000, bob, 2e18);
        vm.prank(admin);
        id = 0;
        donorClaims.setRoot(id, _pair(l256, l1000));
    }

    function test_claim_indexesPast255() public {
        (uint256 id, bytes32 l256, bytes32 l1000) = _bigTree();
        vm.prank(alice);
        donorClaims.claim(id, 256, 1e18, _proof(l1000));
        vm.prank(bob);
        donorClaims.claim(id, 1000, 2e18, _proof(l256));
        assertEq(tokenA.balanceOf(alice), 1e18);
        assertEq(tokenA.balanceOf(bob), 2e18);

        assertTrue(donorClaims.isClaimed(id, 256));
        assertTrue(donorClaims.isClaimed(id, 1000));
        assertFalse(donorClaims.isClaimed(id, 0));
        assertFalse(donorClaims.isClaimed(id, 255));
        assertFalse(donorClaims.isClaimed(id, 999));
        assertEq(donorClaims.claimedWord(id, 0), 0);
        assertEq(donorClaims.claimedWord(id, 1), 1);
        assertEq(donorClaims.claimedWord(id, 2), 0);
        assertEq(donorClaims.claimedWord(id, 3), 1 << 232);

        vm.prank(alice);
        vm.expectRevert(DonorClaims.AlreadyClaimed.selector);
        donorClaims.claim(id, 256, 1e18, _proof(l1000));
        vm.prank(bob);
        vm.expectRevert(DonorClaims.AlreadyClaimed.selector);
        donorClaims.claim(id, 1000, 2e18, _proof(l256));
    }

    function test_claimedWord_isPerTree() public {
        vm.prank(alice);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        assertEq(donorClaims.claimedWord(0, 0), 1);
        assertEq(donorClaims.claimedWord(1, 0), 0);
        vm.expectRevert(DonorClaims.UnknownTree.selector);
        donorClaims.claimedWord(3, 0);
    }

    function test_setRoot_keepsFlagsPast255() public {
        (uint256 id,, bytes32 l1000) = _bigTree();
        vm.prank(alice);
        donorClaims.claim(id, 256, 1e18, _proof(l1000));
        // A new root gives the paid index 256 to carol: it stays paid.
        bytes32 moved = _leaf(256, carol, 1e18);
        vm.prank(admin);
        donorClaims.setRoot(id, _pair(moved, l1000));
        vm.prank(carol);
        vm.expectRevert(DonorClaims.AlreadyClaimed.selector);
        donorClaims.claim(id, 256, 1e18, _proof(l1000));
    }

    function test_claim_revertsUnknownTree() public {
        vm.prank(alice);
        vm.expectRevert(DonorClaims.UnknownTree.selector);
        donorClaims.claim(3, 0, 1, _none());
    }

    function test_claim_revertsWithoutAllowance() public {
        vm.prank(safe);
        tokenA.approve(address(donorClaims), 5e18);
        vm.prank(alice);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientAllowance.selector);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
    }

    function test_claim_noReturnToken() public {
        vm.prank(bob);
        donorClaims.claim(2, 0, 7e6, _none());
        assertEq(usdt.balanceOf(bob), 7e6);
        assertEq(usdt.allowance(safe, address(donorClaims)), 0);
    }

    // --- claimMany ---

    function test_claimManyRejectsListedCallerBeforePayingAnyLeaf() public {
        DonorClaims.Claim[] memory c = new DonorClaims.Claim[](2);
        c[0] = DonorClaims.Claim(0, 0, 10e18, _proof(a1));
        c[1] = DonorClaims.Claim(1, 0, 5e18, _none());
        oracle.list(alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(DonorClaims.SanctionedRecipient.selector, alice));
        donorClaims.claimMany(c);
        assertFalse(donorClaims.isClaimed(0, 0));
        assertFalse(donorClaims.isClaimed(1, 0));
    }

    function test_claimMany_twoTreesTwoTokens() public {
        DonorClaims.Claim[] memory c = new DonorClaims.Claim[](2);
        c[0] = DonorClaims.Claim(0, 0, 10e18, _proof(a1));
        c[1] = DonorClaims.Claim(1, 0, 5e18, _none());
        vm.expectCall(address(oracle), abi.encodeCall(ISanctionsOracle.isSanctioned, (alice)), 1);
        vm.prank(alice);
        donorClaims.claimMany(c);
        assertEq(tokenA.balanceOf(alice), 10e18);
        assertEq(tokenB.balanceOf(alice), 5e18);
    }

    function test_claimMany_duplicateItemReverts() public {
        DonorClaims.Claim[] memory c = new DonorClaims.Claim[](2);
        c[0] = DonorClaims.Claim(1, 0, 5e18, _none());
        c[1] = DonorClaims.Claim(1, 0, 5e18, _none());
        vm.prank(alice);
        vm.expectRevert(DonorClaims.AlreadyClaimed.selector);
        donorClaims.claimMany(c);
        assertEq(tokenB.balanceOf(alice), 0);
        assertFalse(donorClaims.isClaimed(1, 0));
    }

    // --- setRoot ---

    function test_setRoot_movesUnpaidClaim() public {
        vm.prank(alice);
        donorClaims.claim(0, 0, 10e18, _proof(a1));

        bytes32 moved = _leaf(1, carol, 20e18);
        vm.expectEmit(address(donorClaims));
        emit RootSet(0, _pair(a0, moved));
        vm.prank(admin);
        donorClaims.setRoot(0, _pair(a0, moved));

        vm.prank(bob);
        vm.expectRevert(DonorClaims.InvalidProof.selector);
        donorClaims.claim(0, 1, 20e18, _proof(a0));

        vm.prank(carol);
        donorClaims.claim(0, 1, 20e18, _proof(a0));
        assertEq(tokenA.balanceOf(carol), 20e18);

        assertTrue(donorClaims.isClaimed(0, 0));
        vm.prank(alice);
        vm.expectRevert(DonorClaims.AlreadyClaimed.selector);
        donorClaims.claim(0, 0, 10e18, _proof(moved));
    }

    // --- pause ---

    function test_pause_blocksClaims() public {
        vm.prank(pauser);
        donorClaims.pause();

        vm.startPrank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        DonorClaims.Claim[] memory c = new DonorClaims.Claim[](1);
        c[0] = DonorClaims.Claim(1, 0, 5e18, _none());
        vm.expectRevert(Pausable.EnforcedPause.selector);
        donorClaims.claimMany(c);
        vm.stopPrank();

        vm.prank(pauser);
        donorClaims.unpause();
        vm.startPrank(alice);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        donorClaims.claimMany(c);
        vm.stopPrank();
        assertEq(tokenB.balanceOf(alice), 5e18);
    }

    // --- roles and setup ---

    function test_roles() public {
        bytes32 rootRole = donorClaims.DEFAULT_ADMIN_ROLE();
        bytes32 pauseRole = donorClaims.PAUSER_ROLE();
        assertEq(pauseRole, keccak256("PAUSER_ROLE"));
        assertTrue(donorClaims.hasRole(rootRole, admin));
        assertTrue(donorClaims.hasRole(pauseRole, pauser));
        assertTrue(donorClaims.hasRole(pauseRole, pauser2));
        assertFalse(donorClaims.hasRole(pauseRole, admin));
        assertFalse(donorClaims.hasRole(rootRole, pauser));
        assertFalse(donorClaims.hasRole(rootRole, address(this)));
        assertFalse(donorClaims.hasRole(pauseRole, address(this)));

        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, rootRole)
        );
        vm.prank(alice);
        donorClaims.addTree(safe, address(tokenA), bytes32(0), "x");

        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, rootRole)
        );
        vm.prank(alice);
        donorClaims.setRoot(0, bytes32(0));

        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, pauseRole)
        );
        vm.prank(admin);
        donorClaims.pause();

        vm.prank(pauser);
        donorClaims.pause();
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, pauseRole)
        );
        vm.prank(alice);
        donorClaims.unpause();

        vm.startPrank(admin);
        vm.expectRevert(DonorClaims.ZeroAddress.selector);
        donorClaims.addTree(address(0), address(tokenA), bytes32(0), "x");
        vm.expectRevert(DonorClaims.ZeroAddress.selector);
        donorClaims.addTree(safe, address(0), bytes32(0), "x");
        vm.expectRevert(DonorClaims.UnknownTree.selector);
        donorClaims.setRoot(3, bytes32(0));
        vm.stopPrank();
    }

    function test_secondPauserCanPauseAndUnpause() public {
        vm.prank(pauser2);
        donorClaims.pause();
        assertTrue(donorClaims.paused());
        vm.prank(pauser2);
        donorClaims.unpause();
        assertFalse(donorClaims.paused());
    }

    function test_constructor_rejectsZeroAddresses() public {
        address[] memory pausers = new address[](1);
        pausers[0] = pauser;
        vm.expectRevert(DonorClaims.ZeroAddress.selector);
        new DonorClaims(address(0), pausers, recipient, INITIAL_DEADLINE);
        vm.expectRevert(DonorClaims.ZeroAddress.selector);
        new DonorClaims(admin, pausers, address(0), INITIAL_DEADLINE);
        pausers[0] = address(0);
        vm.expectRevert(DonorClaims.ZeroAddress.selector);
        new DonorClaims(admin, pausers, recipient, INITIAL_DEADLINE);
    }

    function test_constructorSetsRecipientAndInitialDeadline() public {
        assertEq(donorClaims.sweepRecipient(), recipient);
        assertEq(donorClaims.deadline(), INITIAL_DEADLINE);
        vm.expectRevert(DonorClaims.ZeroDeadline.selector);
        new DonorClaims(admin, new address[](0), recipient, 0);
    }

    function test_addTree_storesAndEmits() public {
        address otherSafe = makeAddr("other safe");
        vm.expectEmit(address(donorClaims));
        emit TreeAdded(3, otherSafe, address(tokenA), bytes32(uint256(7)), "slug");
        vm.prank(admin);
        uint256 id = donorClaims.addTree(otherSafe, address(tokenA), bytes32(uint256(7)), "slug");
        assertEq(id, 3);
        assertEq(donorClaims.treeCount(), 4);
        (address s, address t, bytes32 r) = donorClaims.trees(3);
        assertEq(s, otherSafe);
        assertEq(t, address(tokenA));
        assertEq(r, bytes32(uint256(7)));
        assertEq(donorClaims.claimedWord(3, 0), 0);
    }

    function test_deadlineCanReopenUnsweptClaimsAfterExpiry() public {
        uint64 cutoff = donorClaims.deadline();
        vm.warp(cutoff - 1);
        vm.prank(alice);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        vm.startPrank(admin);
        vm.expectRevert(DonorClaims.ClaimsStillOpen.selector);
        donorClaims.sweep(0);

        vm.warp(cutoff);
        vm.expectRevert(DonorClaims.ClaimsClosed.selector);
        donorClaims.claim(0, 1, 20e18, _proof(a0));
        vm.expectRevert(DonorClaims.ClaimsClosed.selector);
        donorClaims.claimMany(new DonorClaims.Claim[](0));
        vm.expectRevert(DonorClaims.ClaimsClosed.selector);
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), carol);
        vm.expectRevert(DonorClaims.ClaimsClosed.selector);
        donorClaims.setRoot(0, a0);
        vm.expectRevert(DonorClaims.ClaimsClosed.selector);
        donorClaims.addTree(safe, address(tokenA), a0, "late");

        vm.expectEmit(address(donorClaims));
        emit DonorClaims.DeadlineChanged(cutoff, cutoff + 1 days);
        donorClaims.setDeadline(cutoff + 1 days);
        vm.stopPrank();
        vm.prank(bob);
        donorClaims.claim(0, 1, 20e18, _proof(a0));

        vm.startPrank(admin);
        donorClaims.setDeadline(cutoff);
        donorClaims.sweep(1);
        donorClaims.setDeadline(cutoff + 2 days);
        vm.expectRevert(DonorClaims.ClaimsStillOpen.selector);
        donorClaims.sweep(2);
        vm.stopPrank();
        vm.prank(bob);
        donorClaims.claim(2, 0, 7e6, _none());
        assertEq(usdt.balanceOf(bob), 7e6);
    }

    function test_sweepOnlyMovesCurrentAllowanceForTheRegisteredPair() public {
        vm.prank(alice);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        vm.warp(donorClaims.deadline());
        vm.startPrank(admin);
        vm.expectEmit(address(donorClaims));
        emit DonorClaims.Swept(safe, address(tokenA), 20e18);
        donorClaims.sweep(0);
        assertTrue(donorClaims.swept(safe, address(tokenA)));
        assertEq(tokenA.balanceOf(recipient), 20e18);
        assertEq(tokenA.balanceOf(safe), 70e18);
        assertEq(tokenA.allowance(safe, address(donorClaims)), 0);
        assertEq(tokenB.allowance(safe, address(donorClaims)), 5e18);
        assertFalse(donorClaims.isClaimed(0, 1));
        vm.expectRevert(DonorClaims.PairSwept.selector);
        donorClaims.sweep(0);
        donorClaims.sweep(2);
        assertEq(usdt.balanceOf(recipient), 7e6);
        vm.stopPrank();
    }

    function test_sweepClosesOnlyTheRegisteredSafeAndToken() public {
        address otherSafe = makeAddr("other safe");
        tokenA.mint(otherSafe, 10e18);
        vm.prank(otherSafe);
        tokenA.approve(address(donorClaims), 10e18);
        vm.startPrank(admin);
        vm.expectRevert(DonorClaims.TreeAlreadyExists.selector);
        donorClaims.addTree(safe, address(tokenA), a0, "another-label");
        uint256 otherPair = donorClaims.addTree(otherSafe, address(tokenA), a0, "other-safe");
        uint64 cutoff = donorClaims.deadline();
        vm.warp(cutoff);
        donorClaims.sweep(0);
        donorClaims.setDeadline(cutoff + 1 days);
        vm.stopPrank();

        // A fresh approval cannot reopen a swept pair.
        vm.prank(safe);
        tokenA.approve(address(donorClaims), 30e18);
        vm.startPrank(admin);
        vm.expectRevert(DonorClaims.TreeAlreadyExists.selector);
        donorClaims.addTree(safe, address(tokenA), a0, "later");
        vm.expectRevert(DonorClaims.PairSwept.selector);
        donorClaims.setRoot(0, a1);
        vm.expectRevert(DonorClaims.PairSwept.selector);
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), address(0));
        vm.stopPrank();

        vm.startPrank(alice);
        vm.expectRevert(DonorClaims.PairSwept.selector);
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        DonorClaims.Claim[] memory claims = new DonorClaims.Claim[](2);
        claims[0] = DonorClaims.Claim(1, 0, 5e18, _none());
        claims[1] = DonorClaims.Claim(0, 0, 10e18, _proof(a1));
        vm.expectRevert(DonorClaims.PairSwept.selector);
        donorClaims.claimMany(claims);
        assertFalse(donorClaims.isClaimed(1, 0));

        claims[1] = DonorClaims.Claim(otherPair, 0, 10e18, _none());
        donorClaims.claimMany(claims);
        vm.stopPrank();
        assertEq(tokenA.balanceOf(alice), 10e18);
        assertEq(tokenB.balanceOf(alice), 5e18);
        assertEq(tokenA.allowance(safe, address(donorClaims)), 30e18);
    }

    function _twoIds(uint256 first, uint256 second) internal pure returns (uint256[] memory ids) {
        ids = new uint256[](2);
        ids[0] = first;
        ids[1] = second;
    }

    function test_sweepManyPaysEachAllowanceAndEmitsPerPair() public {
        uint256[] memory ids = _twoIds(0, 2);
        vm.warp(donorClaims.deadline());
        vm.expectEmit(address(donorClaims));
        emit DonorClaims.Swept(safe, address(tokenA), 30e18);
        vm.expectEmit(address(donorClaims));
        emit DonorClaims.Swept(safe, address(usdt), 7e6);
        vm.prank(admin);
        donorClaims.sweepMany(ids);
        assertEq(tokenA.balanceOf(recipient), 30e18);
        assertEq(usdt.balanceOf(recipient), 7e6);
        assertTrue(donorClaims.swept(safe, address(tokenA)));
        assertTrue(donorClaims.swept(safe, address(usdt)));
        assertFalse(donorClaims.swept(safe, address(tokenB)));
        assertFalse(donorClaims.swept(bob, address(tokenA)));
    }

    function test_sweepManyRollsBackOnDuplicateOrFailedTransfer() public {
        vm.warp(donorClaims.deadline());
        vm.prank(admin);
        vm.expectRevert(DonorClaims.PairSwept.selector);
        donorClaims.sweepMany(_twoIds(0, 0));

        vm.prank(safe);
        tokenB.approve(address(donorClaims), 101e18);
        vm.prank(admin);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector);
        donorClaims.sweepMany(_twoIds(0, 1));
        assertEq(tokenA.balanceOf(recipient), 0);
        assertEq(tokenA.allowance(safe, address(donorClaims)), 30e18);
        assertFalse(donorClaims.swept(safe, address(tokenA)));
        assertFalse(donorClaims.swept(safe, address(tokenB)));
    }

    function test_sweepManyRequiresAdminExpiryAndUnpaused() public {
        uint256[] memory ids = _twoIds(0, 1);
        vm.prank(admin);
        vm.expectRevert(DonorClaims.ClaimsStillOpen.selector);
        donorClaims.sweepMany(ids);
        vm.warp(donorClaims.deadline());
        vm.startPrank(pauser);
        vm.expectPartialRevert(IAccessControl.AccessControlUnauthorizedAccount.selector);
        donorClaims.sweepMany(ids);
        donorClaims.pause();
        vm.stopPrank();
        vm.prank(admin);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        donorClaims.sweepMany(ids);
    }

    function test_unsuccessfulSweepLeavesPairUnswept() public {
        vm.warp(donorClaims.deadline());
        vm.prank(safe);
        tokenA.approve(address(donorClaims), 0);
        vm.startPrank(admin);
        vm.expectRevert(DonorClaims.NothingToSweep.selector);
        donorClaims.sweep(0);
        vm.expectRevert(DonorClaims.UnknownTree.selector);
        donorClaims.sweep(99);
        vm.stopPrank();

        vm.prank(safe);
        tokenA.approve(address(donorClaims), 101e18);
        vm.prank(admin);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector);
        donorClaims.sweep(0);
        assertFalse(donorClaims.swept(safe, address(tokenA)));
        assertEq(tokenA.allowance(safe, address(donorClaims)), 101e18);
        tokenA.mint(safe, 1e18);
        vm.prank(admin);
        donorClaims.sweep(0);
        assertEq(tokenA.balanceOf(recipient), 101e18);
    }

    function test_deadlineAndSweepPermissionsAndPause() public {
        uint64 cutoff = donorClaims.deadline();
        vm.warp(cutoff);
        vm.startPrank(pauser);
        vm.expectPartialRevert(IAccessControl.AccessControlUnauthorizedAccount.selector);
        donorClaims.setDeadline(cutoff + 1);
        vm.expectPartialRevert(IAccessControl.AccessControlUnauthorizedAccount.selector);
        donorClaims.sweep(1);
        donorClaims.pause();
        vm.stopPrank();
        vm.startPrank(admin);
        vm.expectRevert(DonorClaims.ZeroDeadline.selector);
        donorClaims.setDeadline(0);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        donorClaims.sweep(1);
        vm.stopPrank();
        vm.prank(pauser);
        donorClaims.unpause();
        vm.prank(admin);
        donorClaims.sweep(1);
    }

    // --- adminClaim ---

    function test_adminClaim_paysChosenAddress() public {
        vm.expectEmit(address(donorClaims));
        emit Claimed(0, 1, bob, dave, 20e18, true);
        vm.prank(admin);
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), dave);
        assertEq(tokenA.balanceOf(dave), 20e18);
        assertEq(tokenA.balanceOf(bob), 0);

        vm.prank(bob);
        vm.expectRevert(DonorClaims.AlreadyClaimed.selector);
        donorClaims.claim(0, 1, 20e18, _proof(a0));
    }

    function test_adminClaimScreensOnlyThePayoutAddress() public {
        oracle.list(bob);
        oracle.list(admin);
        oracle.list(carol);
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(DonorClaims.SanctionedRecipient.selector, carol));
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), carol);
        assertFalse(donorClaims.isClaimed(0, 1));
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), dave);
        assertEq(tokenA.balanceOf(dave), 20e18);
        vm.stopPrank();
    }

    function test_adminClaimZeroDestinationScreensTheTreeSafe() public {
        oracle.list(safe);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(DonorClaims.SanctionedRecipient.selector, safe));
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), address(0));
        assertFalse(donorClaims.isClaimed(0, 1));
        assertEq(tokenA.allowance(safe, address(donorClaims)), 30e18);
    }

    function test_adminClaim_zeroReturnsToSafe() public {
        vm.expectEmit(address(donorClaims));
        emit Claimed(0, 1, bob, safe, 20e18, true);
        vm.prank(admin);
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), address(0));
        assertEq(tokenA.balanceOf(safe), 100e18);
        assertEq(tokenA.allowance(safe, address(donorClaims)), 10e18);
        assertTrue(donorClaims.isClaimed(0, 1));
    }

    function test_adminClaim_zeroRevertsWhenSafeEmpty() public {
        vm.prank(safe);
        assertTrue(tokenA.transfer(dave, 100e18));
        vm.prank(admin);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector);
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), address(0));
        assertFalse(donorClaims.isClaimed(0, 1));
    }

    function test_adminClaim_revertsBadProof() public {
        vm.prank(admin);
        vm.expectRevert(DonorClaims.InvalidProof.selector);
        donorClaims.adminClaim(0, 1, carol, 20e18, _proof(a0), dave);
    }

    function test_adminClaim_revertsWithoutRole() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, bob, donorClaims.DEFAULT_ADMIN_ROLE()
            )
        );
        vm.prank(bob);
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), dave);
    }

    function test_adminClaim_revertsWhenPaused() public {
        vm.prank(pauser);
        donorClaims.pause();
        vm.prank(admin);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        donorClaims.adminClaim(0, 1, bob, 20e18, _proof(a0), dave);
    }

    // --- the tree builder's leaves (scripts/claim-trees.ts) ---

    function test_builderFixture() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/../shared/vote/fixtures/claim-tree.json"));
        bytes32 root = vm.parseJsonBytes32(json, ".root");
        uint256 total = vm.parseUint(vm.parseJsonString(json, ".total"));
        tokenA.mint(safe, total);
        vm.prank(safe);
        tokenA.approve(address(donorClaims), total);
        vm.prank(admin);
        uint256 id = 0;
        donorClaims.setRoot(id, root);

        uint256 n = 3;
        assertTrue(vm.keyExistsJson(json, ".leaves[2]"));
        assertFalse(vm.keyExistsJson(json, ".leaves[3]"));
        for (uint256 i; i < n; ++i) {
            string memory at = string.concat(".leaves[", vm.toString(i), "]");
            address account = vm.parseJsonAddress(json, string.concat(at, ".account"));
            uint256 amount = vm.parseUint(vm.parseJsonString(json, string.concat(at, ".amount")));
            bytes32[] memory proof = vm.parseJsonBytes32Array(json, string.concat(at, ".proof"));
            uint256 before = tokenA.balanceOf(account);
            vm.prank(account);
            donorClaims.claim(id, vm.parseJsonUint(json, string.concat(at, ".index")), amount, proof);
            assertEq(tokenA.balanceOf(account) - before, amount);
        }
    }

    // --- gas ---

    function test_gas_sweepTwice() public {
        vm.warp(donorClaims.deadline());
        vm.startPrank(admin);
        vm.startSnapshotGas("sweepTwice");
        donorClaims.sweep(0);
        donorClaims.sweep(1);
        vm.stopSnapshotGas();
        vm.stopPrank();
    }

    function test_gas_sweepMany2() public {
        uint256[] memory ids = _twoIds(0, 1);
        vm.warp(donorClaims.deadline());
        vm.prank(admin);
        vm.startSnapshotGas("sweepMany2");
        donorClaims.sweepMany(ids);
        vm.stopSnapshotGas();
    }

    function test_gas_claim() public {
        vm.prank(alice);
        vm.startSnapshotGas("claim");
        donorClaims.claim(0, 0, 10e18, _proof(a1));
        console.log("claim gas", vm.stopSnapshotGas());
    }

    function test_gas_claimMany2() public {
        DonorClaims.Claim[] memory c = new DonorClaims.Claim[](2);
        c[0] = DonorClaims.Claim(0, 0, 10e18, _proof(a1));
        c[1] = DonorClaims.Claim(1, 0, 5e18, _none());
        vm.prank(alice);
        vm.startSnapshotGas("claimMany2");
        donorClaims.claimMany(c);
        console.log("claimMany(2) gas", vm.stopSnapshotGas());
    }
}
